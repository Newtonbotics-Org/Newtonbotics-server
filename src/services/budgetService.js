const mongoose = require('mongoose');
const BudgetAccount = require('../models/BudgetAccount');
const BudgetTransaction = require('../models/BudgetTransaction');

const ACCOUNT_KEY = 'club_main';

function toPaise(rupees) {
  const num = Number(rupees);
  if (!Number.isFinite(num)) return NaN;
  return Math.round(num * 100);
}

function fromPaise(paise) {
  return Math.round(Number(paise || 0)) / 100;
}

function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function serializeAccount(acc) {
  const doc = acc || {
    key: ACCOUNT_KEY,
    isInitialized: false,
    openingBalancePaise: 0,
    currentBalancePaise: 0,
    totalCreditsPaise: 0,
    totalDebitsPaise: 0,
    initializedAt: null,
    initializedByName: '',
  };
  return {
    key: doc.key || ACCOUNT_KEY,
    isInitialized: Boolean(doc.isInitialized),
    openingBalance: fromPaise(doc.openingBalancePaise),
    openingBalancePaise: doc.openingBalancePaise || 0,
    currentBalance: fromPaise(doc.currentBalancePaise),
    currentBalancePaise: doc.currentBalancePaise || 0,
    totalMoneyReceived: fromPaise(doc.totalCreditsPaise),
    totalMoneyReceivedPaise: doc.totalCreditsPaise || 0,
    totalMoneySpent: fromPaise(doc.totalDebitsPaise),
    totalMoneySpentPaise: doc.totalDebitsPaise || 0,
    initializedAt: doc.initializedAt || null,
    initializedByName: doc.initializedByName || '',
  };
}

function serializeTransaction(tx) {
  return {
    _id: tx._id,
    transactionType: tx.transactionType,
    direction: tx.direction,
    amount: fromPaise(tx.amountPaise),
    amountPaise: tx.amountPaise,
    previousBalance: fromPaise(tx.previousBalancePaise),
    previousBalancePaise: tx.previousBalancePaise,
    newBalance: fromPaise(tx.newBalancePaise),
    newBalancePaise: tx.newBalancePaise,
    description: tx.description,
    reason: tx.reason || '',
    linkedOrderId: tx.linkedOrderId || null,
    linkedOrderReference: tx.linkedOrderReference || '',
    linkedPaymentReference: tx.linkedPaymentReference || '',
    linkedReimbursementId: tx.linkedReimbursementId || null,
    linkedReimbursementRequestId: tx.linkedReimbursementRequestId || '',
    performedBy: tx.performedBy || null,
    performedByName: tx.performedByName || 'System',
    createdAt: tx.createdAt,
  };
}

async function runWithOptionalTransaction(fn) {
  const session = await mongoose.startSession();
  try {
    let result;
    try {
      await session.withTransaction(async () => {
        result = await fn(session);
      });
      return result;
    } catch (err) {
      const msg = String(err?.message || '');
      if (
        msg.includes('Transaction numbers are only allowed on a replica set member') ||
        msg.includes('sessions are not supported')
      ) {
        return fn(null);
      }
      throw err;
    }
  } finally {
    await session.endSession();
  }
}

async function applyAtomicBalanceUpdate({
  direction,
  amountPaise,
  session,
  allowNegative = false,
}) {
  const delta = direction === 'credit' ? amountPaise : -amountPaise;
  const creditInc = direction === 'credit' ? amountPaise : 0;
  const debitInc = direction === 'debit' ? amountPaise : 0;

  let existing = await BudgetAccount.findOne({ key: ACCOUNT_KEY }).session(session || null);
  if (!existing) {
    existing = await BudgetAccount.create(
      [
        {
          key: ACCOUNT_KEY,
          isInitialized: false,
          openingBalancePaise: 0,
          currentBalancePaise: 0,
          totalCreditsPaise: 0,
          totalDebitsPaise: 0,
        },
      ],
      session ? { session } : {}
    ).then((docs) => docs[0]);
  }

  const filter = {
    key: ACCOUNT_KEY,
    version: existing.version,
  };
  if (direction === 'debit' && !allowNegative) {
    filter.currentBalancePaise = { $gte: amountPaise };
  }

  const updated = await BudgetAccount.findOneAndUpdate(
    filter,
    {
      $inc: {
        currentBalancePaise: delta,
        totalCreditsPaise: creditInc,
        totalDebitsPaise: debitInc,
        version: 1,
      },
    },
    { new: true, session: session || undefined }
  );

  if (!updated) {
    if (direction === 'debit' && !allowNegative && existing.currentBalancePaise < amountPaise) {
      throw createHttpError(400, 'Insufficient budget balance for this debit.');
    }
    throw createHttpError(409, 'Budget balance update conflicted with a concurrent transaction. Please retry.');
  }

  const newBalancePaise = updated.currentBalancePaise;
  const previousBalancePaise = newBalancePaise - delta;
  return { account: updated, previousBalancePaise, newBalancePaise };
}

async function initializeBudget({ amountRupees, reason, actorId, actorName }) {
  const amountPaise = toPaise(amountRupees);
  if (!Number.isInteger(amountPaise) || amountPaise < 0) {
    throw createHttpError(400, 'Opening balance must be a non-negative amount.');
  }

  return runWithOptionalTransaction(async (session) => {
    const existing = await BudgetAccount.findOne({ key: ACCOUNT_KEY }).session(session || null);
    if (existing?.isInitialized) {
      throw createHttpError(
        409,
        'Initial budget has already been configured. Record subsequent changes as manual adjustments.'
      );
    }

    const now = new Date();
    const account = await BudgetAccount.findOneAndUpdate(
      { key: ACCOUNT_KEY, isInitialized: { $ne: true } },
      {
        $set: {
          key: ACCOUNT_KEY,
          isInitialized: true,
          openingBalancePaise: amountPaise,
          currentBalancePaise: amountPaise,
          totalCreditsPaise: 0,
          totalDebitsPaise: 0,
          initializedAt: now,
          initializedBy: actorId || null,
          initializedByName: actorName || 'Admin',
        },
        $inc: { version: 1 },
      },
      { upsert: true, new: true, session: session || undefined }
    );

    if (!account) {
      throw createHttpError(409, 'Initial budget has already been configured.');
    }

    let transaction = null;
    if (amountPaise > 0) {
      const [created] = await BudgetTransaction.create(
        [
          {
            accountKey: ACCOUNT_KEY,
            transactionType: 'opening_balance',
            direction: 'credit',
            amountPaise,
            previousBalancePaise: 0,
            newBalancePaise: amountPaise,
            description: 'Initial club budget configured',
            reason: reason || 'Initial opening balance setup',
            idempotencyKey: 'opening_balance:club_main',
            performedBy: actorId || null,
            performedByName: actorName || 'Admin',
          },
        ],
        session ? { session } : {}
      );
      transaction = created;
    }

    return {
      account: serializeAccount(account),
      transaction: transaction ? serializeTransaction(transaction) : null,
    };
  });
}

async function recordLedgerEntry({
  transactionType,
  direction,
  amountRupees,
  amountPaise: explicitPaise,
  description,
  reason = '',
  idempotencyKey,
  linkedOrderId = null,
  linkedOrderReference = '',
  linkedPaymentReference = '',
  linkedReimbursementId = null,
  linkedReimbursementRequestId = '',
  performedBy = null,
  performedByName = 'System',
  allowNegative = false,
}) {
  const amountPaise = explicitPaise !== undefined ? Number(explicitPaise) : toPaise(amountRupees);
  if (!Number.isInteger(amountPaise) || amountPaise <= 0) {
    throw createHttpError(400, 'Transaction amount must be greater than zero.');
  }

  if (idempotencyKey) {
    const existingTx = await BudgetTransaction.findOne({ idempotencyKey }).lean();
    if (existingTx) {
      const acc = await BudgetAccount.findOne({ key: ACCOUNT_KEY }).lean();
      return {
        duplicate: true,
        account: serializeAccount(acc),
        transaction: serializeTransaction(existingTx),
      };
    }
  }

  return runWithOptionalTransaction(async (session) => {
    if (idempotencyKey) {
      const existingTx = await BudgetTransaction.findOne({ idempotencyKey }).session(session || null).lean();
      if (existingTx) {
        const acc = await BudgetAccount.findOne({ key: ACCOUNT_KEY }).session(session || null).lean();
        return {
          duplicate: true,
          account: serializeAccount(acc),
          transaction: serializeTransaction(existingTx),
        };
      }
    }

    const { account, previousBalancePaise, newBalancePaise } = await applyAtomicBalanceUpdate({
      direction,
      amountPaise,
      session,
      allowNegative,
    });

    const [created] = await BudgetTransaction.create(
      [
        {
          accountKey: ACCOUNT_KEY,
          transactionType,
          direction,
          amountPaise,
          previousBalancePaise,
          newBalancePaise,
          description,
          reason,
          ...(idempotencyKey ? { idempotencyKey } : {}),
          linkedOrderId,
          linkedOrderReference,
          linkedPaymentReference,
          linkedReimbursementId,
          linkedReimbursementRequestId,
          performedBy,
          performedByName,
        },
      ],
      session ? { session } : {}
    );

    return {
      duplicate: false,
      account: serializeAccount(account),
      transaction: serializeTransaction(created),
    };
  });
}

async function recordManualAdjustment({ direction, amountRupees, reason, actorId, actorName }) {
  const trimmedReason = String(reason || '').trim();
  if (trimmedReason.length < 3) {
    throw createHttpError(400, 'A reason (at least 3 characters) is required for every budget adjustment.');
  }
  const existing = await BudgetAccount.findOne({ key: ACCOUNT_KEY }).lean();
  if (!existing?.isInitialized) {
    throw createHttpError(400, 'Please configure the initial club budget before recording adjustments.');
  }

  return recordLedgerEntry({
    transactionType: direction === 'credit' ? 'manual_credit' : 'manual_debit',
    direction,
    amountRupees,
    description: direction === 'credit' ? `Manual budget increase: ${trimmedReason}` : `Manual budget decrease: ${trimmedReason}`,
    reason: trimmedReason,
    performedBy: actorId || null,
    performedByName: actorName || 'Admin',
    allowNegative: false,
  });
}

async function getBudgetOverview({ type, startDate, endDate, limit = 50, skip = 0 } = {}) {
  const [accountDoc, breakdownAgg] = await Promise.all([
    BudgetAccount.findOne({ key: ACCOUNT_KEY }).lean(),
    BudgetTransaction.aggregate([
      { $match: { accountKey: ACCOUNT_KEY } },
      {
        $group: {
          _id: '$transactionType',
          totalPaise: { $sum: '$amountPaise' },
          count: { $sum: 1 },
        },
      },
    ]),
  ]);

  const totalsByType = {};
  for (const row of breakdownAgg || []) {
    totalsByType[row._id] = row.totalPaise || 0;
  }

  const filter = { accountKey: ACCOUNT_KEY };
  if (type) filter.transactionType = type;
  if (startDate || endDate) {
    filter.createdAt = {};
    if (startDate) filter.createdAt.$gte = new Date(startDate);
    if (endDate) filter.createdAt.$lte = new Date(endDate);
  }

  const parsedLimit = Math.min(Math.max(1, Number(limit) || 50), 100);
  const parsedSkip = Math.max(0, Number(skip) || 0);

  const [txDocs, totalTx] = await Promise.all([
    BudgetTransaction.find(filter)
      .sort({ createdAt: -1 })
      .skip(parsedSkip)
      .limit(parsedLimit)
      .lean(),
    BudgetTransaction.countDocuments(filter),
  ]);

  const orderIncomePaise = (totalsByType.order_payment || 0) - (totalsByType.order_refund || 0);
  const reimbursementSpentPaise =
    (totalsByType.reimbursement_payout || 0) - (totalsByType.reimbursement_reversal || 0);
  const manualCreditsPaise = totalsByType.manual_credit || 0;
  const manualDebitsPaise = totalsByType.manual_debit || 0;

  return {
    account: serializeAccount(accountDoc),
    summary: {
      orderIncome: fromPaise(orderIncomePaise),
      orderIncomePaise,
      reimbursementExpenditure: fromPaise(reimbursementSpentPaise),
      reimbursementExpenditurePaise: reimbursementSpentPaise,
      manualCredits: fromPaise(manualCreditsPaise),
      manualCreditsPaise,
      manualDebits: fromPaise(manualDebitsPaise),
      manualDebitsPaise,
    },
    transactions: txDocs.map(serializeTransaction),
    pagination: {
      total: totalTx,
      limit: parsedLimit,
      skip: parsedSkip,
      hasMore: totalTx > parsedSkip + txDocs.length,
    },
  };
}

module.exports = {
  ACCOUNT_KEY,
  toPaise,
  fromPaise,
  initializeBudget,
  recordLedgerEntry,
  recordManualAdjustment,
  getBudgetOverview,
};
