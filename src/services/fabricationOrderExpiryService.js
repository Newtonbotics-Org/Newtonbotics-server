const FabricationOrder = require('../models/FabricationOrder');
const logger = require('../utils/logger');

const DEFAULT_EXPIRY_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours

const PROTECTED_ORDER_STATUSES = ['Payment Received', 'Processing', 'Completed'];

function getUnpaidExpiryDays() {
  const parsed = Number(process.env.FABRICATION_UNPAID_EXPIRY_DAYS);
  if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 365) {
    return parsed;
  }
  return DEFAULT_EXPIRY_DAYS;
}

function getExpiryCutoffDate(now = new Date(), expiryDays = getUnpaidExpiryDays()) {
  const baseMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  return new Date(baseMs - expiryDays * DAY_MS);
}

function buildExpiredUnpaidFilter(cutoffDate) {
  return {
    isDeleted: { $ne: true },
    createdAt: { $lte: cutoffDate },
    serviceType: { $in: ['3d_printing', 'laser_engraving', 'doom_special'] },
    paymentStatus: 'unpaid',
    paidAmountPaise: { $not: { $gt: 0 } },
    payments: { $size: 0 },
    $or: [
      { paymentReference: { $exists: false } },
      { paymentReference: null },
      { paymentReference: '' },
    ],
    status: { $nin: PROTECTED_ORDER_STATUSES },
    completedAt: null,
  };
}

async function cleanupExpiredUnpaidOrders({
  dryRun = process.env.FABRICATION_EXPIRY_CLEANUP_ENABLED !== 'true',
  now = new Date(),
  batchSize = 200,
} = {}) {
  const expiryDays = getUnpaidExpiryDays();
  const cutoffDate = getExpiryCutoffDate(now, expiryDays);
  const eligibilityFilter = buildExpiredUnpaidFilter(cutoffDate);

  const candidates = await FabricationOrder.find(eligibilityFilter)
    .select('_id orderReference serviceType status paymentStatus paidAmountPaise createdAt')
    .sort({ createdAt: 1 })
    .limit(batchSize)
    .lean();

  if (dryRun) {
    return {
      dryRun: true,
      expiryDays,
      cutoffDate: cutoffDate.toISOString(),
      eligibleCount: candidates.length,
      deletedCount: 0,
      skippedCount: 0,
      orders: candidates.map((o) => ({
        id: String(o._id),
        orderReference: o.orderReference,
        serviceType: o.serviceType,
        status: o.status,
        paymentStatus: o.paymentStatus,
        createdAt: o.createdAt,
      })),
    };
  }

  let deletedCount = 0;
  let skippedCount = 0;
  const deletedReferences = [];
  const reason = `Automatically expired after ${expiryDays} days without payment`;

  for (const candidate of candidates) {
    // Atomic recheck ensures concurrent payment/review updates are never deleted
    const updated = await FabricationOrder.findOneAndUpdate(
      {
        _id: candidate._id,
        ...eligibilityFilter,
      },
      {
        $set: {
          isDeleted: true,
          deletedAt: now,
          deletedByName: 'System (Unpaid Expiry)',
          deleteReason: reason,
        },
        $push: {
          auditTrail: {
            action: 'auto_expired_unpaid',
            fromStatus: candidate.status,
            toStatus: candidate.status,
            note: reason,
            changedByName: 'System',
            changedAt: now,
          },
        },
      },
      { new: true }
    );

    if (updated) {
      deletedCount += 1;
      deletedReferences.push(candidate.orderReference);
    } else {
      skippedCount += 1;
    }
  }

  return {
    dryRun: false,
    expiryDays,
    cutoffDate: cutoffDate.toISOString(),
    eligibleCount: candidates.length,
    deletedCount,
    skippedCount,
    deletedReferences,
  };
}

let cleanupTimer = null;

function scheduleUnpaidOrderExpiryCleanup() {
  if (process.env.NODE_ENV === 'test') return null;

  const runOnce = async (trigger) => {
    try {
      const result = await cleanupExpiredUnpaidOrders();
      logger.info('Fabrication unpaid order expiry check completed', {
        trigger,
        dryRun: result.dryRun,
        eligibleCount: result.eligibleCount,
        deletedCount: result.deletedCount,
        skippedCount: result.skippedCount,
      });
    } catch (err) {
      logger.error('Fabrication unpaid order expiry check failed', {
        trigger,
        message: err.message,
      });
    }
  };

  // Startup catch-up for Render Free after inactivity
  setTimeout(() => void runOnce('startup'), 5000).unref();

  if (!cleanupTimer) {
    cleanupTimer = setInterval(() => void runOnce('interval'), CLEANUP_INTERVAL_MS);
    cleanupTimer.unref();
  }

  return cleanupTimer;
}

module.exports = {
  PROTECTED_ORDER_STATUSES,
  getUnpaidExpiryDays,
  getExpiryCutoffDate,
  buildExpiredUnpaidFilter,
  cleanupExpiredUnpaidOrders,
  scheduleUnpaidOrderExpiryCleanup,
};
