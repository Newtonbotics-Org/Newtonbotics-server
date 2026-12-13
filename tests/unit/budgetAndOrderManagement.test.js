const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { errorHandler } = require('../../src/middleware/errorHandler');

jest.mock('../../src/middleware/auth', () => {
  const actual = jest.requireActual('../../src/middleware/auth');
  return {
    ...actual,
    verifyToken: (req, res, next) => {
      if (!req.headers.authorization) {
        return res.status(401).json({ success: false, message: 'Access token required' });
      }
      const id = req.headers['x-test-userid'] || '507f1f77bcf86cd799439099';
      const role = req.headers['x-test-role'] || 'team_member';
      const subroles = String(req.headers['x-test-subroles'] || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      req.user = {
        id,
        _id: id,
        firstName: 'Test',
        lastName: 'User',
        fullName: 'Test User',
        role,
        subroles,
      };
      next();
    },
    optionalAuth: (req, _res, next) => next(),
  };
});

// In-memory stores for BudgetAccount & BudgetTransaction
let mockAccount = null;
const mockTransactions = [];

jest.mock('mongoose', () => {
  const actual = jest.requireActual('mongoose');
  return {
    ...actual,
    startSession: jest.fn(async () => ({
      withTransaction: async (fn) => fn(),
      endSession: async () => {},
    })),
  };
});

jest.mock('../../src/models/BudgetAccount', () => {
  const cloneDoc = (obj) => ({
    ...obj,
    toObject: () => ({ ...obj }),
  });
  return {
    findOne: jest.fn(() => ({
      session: jest.fn(async () => (mockAccount ? cloneDoc(mockAccount) : null)),
      lean: jest.fn(async () => (mockAccount ? { ...mockAccount } : null)),
      then: (resolve) => resolve(mockAccount ? cloneDoc(mockAccount) : null),
    })),
    create: jest.fn(async (docs) => {
      const doc = Array.isArray(docs) ? docs[0] : docs;
      mockAccount = { _id: new (require('mongoose').Types.ObjectId)(), ...doc };
      return [cloneDoc(mockAccount)];
    }),
    findOneAndUpdate: jest.fn(async (filter, update, options = {}) => {
      if (!mockAccount) {
        if (!options.upsert) return null;
        mockAccount = { _id: new (require('mongoose').Types.ObjectId)(), version: 0 };
      }
      if (filter.isInitialized?.$ne === true && mockAccount.isInitialized === true) {
        return null;
      }
      if (filter.version !== undefined && mockAccount.version !== filter.version) {
        return null;
      }
      if (
        filter.currentBalancePaise?.$gte !== undefined &&
        (mockAccount.currentBalancePaise || 0) < filter.currentBalancePaise.$gte
      ) {
        return null;
      }
      if (update.$set) Object.assign(mockAccount, update.$set);
      if (update.$inc) {
        for (const [k, v] of Object.entries(update.$inc)) {
          mockAccount[k] = (mockAccount[k] || 0) + v;
        }
      }
      return cloneDoc(mockAccount);
    }),
  };
});

jest.mock('../../src/models/BudgetTransaction', () => {
  const TRANSACTION_TYPES = [
    'opening_balance',
    'manual_credit',
    'manual_debit',
    'order_payment',
    'order_refund',
    'reimbursement_payout',
    'reimbursement_reversal',
  ];
  return {
    TRANSACTION_TYPES,
    findOne: jest.fn((filter) => {
      const match =
        mockTransactions.find((t) =>
          filter.idempotencyKey ? t.idempotencyKey === filter.idempotencyKey : false
        ) || null;
      const chain = {
        session: jest.fn(() => chain),
        lean: jest.fn(async () => (match ? { ...match } : null)),
        then: (resolve) => resolve(match),
      };
      return chain;
    }),
    create: jest.fn(async (docs) => {
      const doc = Array.isArray(docs) ? docs[0] : docs;
      if (
        doc.idempotencyKey &&
        mockTransactions.some((t) => t.idempotencyKey === doc.idempotencyKey)
      ) {
        const err = new Error('Duplicate key');
        err.code = 11000;
        throw err;
      }
      const saved = {
        _id: new (require('mongoose').Types.ObjectId)(),
        createdAt: new Date(),
        ...doc,
      };
      mockTransactions.push(saved);
      return [saved];
    }),
    find: jest.fn((query = {}) => {
      let list = [...mockTransactions];
      if (query.transactionType) {
        list = list.filter((t) => t.transactionType === query.transactionType);
      }
      if (query.createdAt) {
        if (query.createdAt.$gte) list = list.filter((t) => t.createdAt >= query.createdAt.$gte);
        if (query.createdAt.$lte) list = list.filter((t) => t.createdAt <= query.createdAt.$lte);
      }
      list.sort((a, b) => b.createdAt - a.createdAt);
      const chain = {
        sort: jest.fn(() => chain),
        skip: jest.fn((n) => {
          list = list.slice(n);
          return chain;
        }),
        limit: jest.fn((n) => {
          list = list.slice(0, n);
          return chain;
        }),
        lean: jest.fn(async () => list),
      };
      return chain;
    }),
    countDocuments: jest.fn(async (query = {}) => {
      let list = [...mockTransactions];
      if (query.transactionType) {
        list = list.filter((t) => t.transactionType === query.transactionType);
      }
      return list.length;
    }),
    aggregate: jest.fn(async () => {
      const map = new Map();
      for (const tx of mockTransactions) {
        map.set(tx.transactionType, (map.get(tx.transactionType) || 0) + tx.amountPaise);
      }
      return Array.from(map.entries()).map(([_id, totalPaise]) => ({ _id, totalPaise }));
    }),
  };
});

// In-memory store for PrintingColour
const mockColours = [];
jest.mock('../../src/models/PrintingColour', () => ({
  countDocuments: jest.fn(async () => mockColours.length),
  find: jest.fn((filter = {}) => {
    let list = [...mockColours];
    if (filter.isActive !== undefined) {
      list = list.filter((c) => c.isActive === filter.isActive);
    }
    const chain = {
      select: jest.fn(() => chain),
      sort: jest.fn(() => chain),
      lean: jest.fn(async () => list),
    };
    return chain;
  }),
  findOne: jest.fn(async (filter = {}) => {
    return (
      mockColours.find((c) => {
        if (filter.normalizedName && c.normalizedName !== filter.normalizedName) return false;
        if (filter._id?.$ne && String(c._id) === String(filter._id.$ne)) return false;
        return true;
      }) || null
    );
  }),
  findById: jest.fn(async (id) => {
    const found = mockColours.find((c) => String(c._id) === String(id));
    if (!found) return null;
    found.save = async () => found;
    return found;
  }),
  create: jest.fn(async (doc) => {
    const rec = {
      _id: new (require('mongoose').Types.ObjectId)(),
      isActive: true,
      ...doc,
      save: async () => rec,
    };
    mockColours.push(rec);
    return rec;
  }),
}));

// In-memory store for FabricationOrder
const mockOrders = new Map();
jest.mock('../../src/models/FabricationOrder', () => {
  const ORDER_STATUSES = [
    'Pending Review',
    'Awaiting Payment',
    'Payment Received',
    'Processing',
    'Completed',
    'Rejected',
    'Cancelled',
  ];
  const SERVICE_TYPES = ['3d_printing', 'laser_engraving', 'doom_special'];
  return {
    ORDER_STATUSES,
    SERVICE_TYPES,
    create: jest.fn(async (doc) => {
      const id = new (require('mongoose').Types.ObjectId)().toString();
      const rec = {
        _id: id,
        status: 'Pending Review',
        paymentStatus: 'unpaid',
        paidAmountPaise: 0,
        refundedAmountPaise: 0,
        payments: [],
        deliveryDateHistory: [],
        auditHistory: [],
        createdAt: new Date(),
        ...doc,
        save: async function () {
          mockOrders.set(this._id, this);
          return this;
        },
        toObject: function () {
          return { ...this };
        },
      };
      mockOrders.set(id, rec);
      return rec;
    }),
    findById: jest.fn((id) => {
      const order = mockOrders.get(String(id));
      const found = order && !order.isDeleted ? order : null;
      const q = {
        select: jest.fn(() => q),
        lean: jest.fn(async () => (found ? { ...found } : null)),
        then: (resolve) => resolve(found),
      };
      return q;
    }),
    findByIdAndUpdate: jest.fn(async (id, update = {}) => {
      const order = mockOrders.get(String(id));
      if (!order || order.isDeleted) return null;
      if (update.$set) Object.assign(order, update.$set);
      if (update.$push) {
        for (const [k, v] of Object.entries(update.$push)) {
          if (!Array.isArray(order[k])) order[k] = [];
          order[k].push(v);
        }
      }
      return order;
    }),
    findOneAndUpdate: jest.fn(async (filter = {}, update = {}) => {
      for (const order of mockOrders.values()) {
        if (order.isDeleted) continue;
        if (filter._id && String(order._id) !== String(filter._id)) continue;
        if (filter.status && order.status !== filter.status) continue;
        if (update.$set) Object.assign(order, update.$set);
        if (update.$push) {
          for (const [k, v] of Object.entries(update.$push)) {
            if (!Array.isArray(order[k])) order[k] = [];
            order[k].push(v);
          }
        }
        return order;
      }
      return null;
    }),
    findOne: jest.fn(async (filter) => {
      for (const order of mockOrders.values()) {
        if (order.isDeleted) continue;
        if (filter.trackingTokenHash && order.trackingTokenHash === filter.trackingTokenHash) {
          return order;
        }
        if (filter._id && String(order._id) === String(filter._id)) {
          return order;
        }
      }
      return null;
    }),
    find: jest.fn(() => {
      const list = Array.from(mockOrders.values()).filter((o) => !o.isDeleted);
      const q = {
        select: jest.fn(() => q),
        sort: jest.fn(() => q),
        limit: jest.fn(() => q),
        then: (resolve) => resolve(list),
      };
      return q;
    }),
  };
});

jest.mock('../../src/models/AdminSettings', () => ({
  getOrCreateGlobalSettings: jest.fn(async () => ({
    fabrication: { paymentQrUrl: 'https://example.com/qr.png', paymentInstructions: 'UPI' },
    save: async () => {},
  })),
}));

jest.mock('../../src/services/emailService', () => ({
  sendFabricationOrderReceivedEmail: jest.fn(async () => ({ sent: true })),
  sendFabricationQuotationEmail: jest.fn(async () => ({ sent: true })),
  sendFabricationPaymentConfirmedEmail: jest.fn(async () => ({ sent: true })),
  sendFabricationStatusEmail: jest.fn(async () => ({ sent: true })),
}));

const mockReimbursements = [];
jest.mock('../../src/models/Reimbursement', () => {
  function MockReimb(data) {
    Object.assign(
      this,
      {
        _id: new (require('mongoose').Types.ObjectId)(),
        requestId: `RMB-2026-000${mockReimbursements.length + 1}`,
        status: 'submitted',
        createdAt: new Date(),
        auditLog: [],
        auditHistory: [],
        auditTrail: [],
      },
      data
    );
    this.save = async () => {
      const idx = mockReimbursements.findIndex((r) => String(r._id) === String(this._id));
      if (idx >= 0) mockReimbursements[idx] = this;
      else mockReimbursements.push(this);
      return this;
    };
  }
  MockReimb.findById = jest.fn(
    async (id) => mockReimbursements.find((r) => String(r._id) === String(id)) || null
  );
  MockReimb.create = async (data) => new MockReimb(data).save();
  return MockReimb;
});

jest.mock('../../src/models/User', () => ({
  findById: jest.fn(async (id) => ({ _id: id, firstName: 'Test', lastName: 'User', email: 'u@example.com' })),
}));
jest.mock('../../src/services/notificationService', () => ({
  createAndSendNotification: jest.fn(async () => ({ success: true })),
}));

const budgetRouter = require('../../src/routes/budget');
const fabricationRouter = require('../../src/routes/fabricationOrders');
const reimbursementRouter = require('../../src/routes/reimbursements');

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/budget', budgetRouter);
  app.use('/api/fabrication-orders', fabricationRouter);
  app.use('/api/reimbursements', reimbursementRouter);
  app.use(errorHandler);
  return app;
}

describe('Budget Management, Order Colour/Delivery Date & Financial Integrity', () => {
  beforeEach(() => {
    mockAccount = null;
    mockTransactions.length = 0;
    mockColours.length = 0;
    mockOrders.clear();
    mockReimbursements.length = 0;
  });

  test('enforces strict RBAC on budget endpoints (admin, lab_president, lab_vice_president, finance_manager allowed; others 403)', async () => {
    const app = makeApp();
    const allowedHeaders = [
      { Authorization: 'Bearer t', 'x-test-role': 'admin' },
      { Authorization: 'Bearer t', 'x-test-role': 'team_member', 'x-test-subroles': 'lab_president' },
      { Authorization: 'Bearer t', 'x-test-role': 'team_member', 'x-test-subroles': 'lab_vice_president' },
      { Authorization: 'Bearer t', 'x-test-role': 'team_member', 'x-test-subroles': 'finance_manager' },
    ];
    for (const headers of allowedHeaders) {
      const res = await request(app).get('/api/budget').set(headers);
      expect(res.status).toBe(200);
    }

    const deniedHeaders = [
      { Authorization: 'Bearer t', 'x-test-role': 'team_member' },
      { Authorization: 'Bearer t', 'x-test-role': 'team_member', 'x-test-subroles': 'inventory_manager' },
      { Authorization: 'Bearer t', 'x-test-role': 'team_member', 'x-test-subroles': 'event_manager' },
      { Authorization: 'Bearer t', 'x-test-role': 'team_member', 'x-test-subroles': 'project_manager' },
      { Authorization: 'Bearer t', 'x-test-role': 'team_member', 'x-test-subroles': 'social_media_manager' },
      { Authorization: 'Bearer t', 'x-test-role': 'unknown_role' },
    ];
    for (const headers of deniedHeaders) {
      const getRes = await request(app).get('/api/budget').set(headers);
      expect(getRes.status).toBe(403);
      const initRes = await request(app).post('/api/budget/initialize').set(headers).send({ openingBalance: 1000 });
      expect(initRes.status).toBe(403);
      const adjRes = await request(app)
        .post('/api/budget/adjustments')
        .set(headers)
        .send({ direction: 'credit', amount: 100, reason: 'Test' });
      expect(adjRes.status).toBe(403);
    }
  });

  test('initializes budget once, enforces mandatory reason & paise precision on manual adjustments', async () => {
    const app = makeApp();
    const financeHeaders = {
      Authorization: 'Bearer t',
      'x-test-role': 'team_member',
      'x-test-subroles': 'finance_manager',
    };

    const init = await request(app)
      .post('/api/budget/initialize')
      .set(financeHeaders)
      .send({ openingBalance: 1000.25, reason: 'Initial lab fund' });
    expect(init.status).toBe(201);
    expect(init.body.data.account.currentBalance).toBe(1000.25);

    // Cannot re-initialize
    const dupInit = await request(app)
      .post('/api/budget/initialize')
      .set(financeHeaders)
      .send({ openingBalance: 5000 });
    expect(dupInit.status).toBe(409);

    // Missing reason rejected
    const noReason = await request(app)
      .post('/api/budget/adjustments')
      .set(financeHeaders)
      .send({ direction: 'credit', amount: 50 });
    expect(noReason.status).toBe(400);

    // Credit with paise precision
    const credit = await request(app)
      .post('/api/budget/adjustments')
      .set(financeHeaders)
      .send({ direction: 'credit', amount: 250.75, reason: 'Grant top-up' });
    expect(credit.status).toBe(201);
    expect(credit.body.data.transaction.previousBalance).toBe(1000.25);
    expect(credit.body.data.transaction.newBalance).toBe(1251);

    // Debit exceeding balance rejected
    const overDebit = await request(app)
      .post('/api/budget/adjustments')
      .set(financeHeaders)
      .send({ direction: 'debit', amount: 2000, reason: 'Too large' });
    expect(overDebit.status).toBe(400);

    const overview = await request(app).get('/api/budget').set(financeHeaders);
    expect(overview.status).toBe(200);
    expect(overview.body.data.account.currentBalance).toBe(1251);
    expect(overview.body.data.summary.manualCredits).toBe(250.75);
    expect(overview.body.data.transactions.length).toBe(2);
  });

  test('integrates 3D printing partial payments, deduplication, and refunds with budget ledger', async () => {
    const app = makeApp();
    const adminHeaders = { Authorization: 'Bearer t', 'x-test-role': 'team_member', 'x-test-subroles': 'lab_president' };

    await request(app).post('/api/budget/initialize').set(adminHeaders).send({ openingBalance: 1000 });

    const createRes = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Aarush',
      customerPhone: '+919876543210',
      customerEmail: 'aarush@gmail.com',
      serviceType: '3d_printing',
      modelName: 'Chassis',
      modelUrl: 'https://example.com/chassis.stl',
      sizingMode: 'default',
      colourCount: 1,
      selectedColours: ['Black'],
    });
    expect(createRes.status).toBe(201);
    const listRes = await request(app).get('/api/fabrication-orders/admin').set(adminHeaders);
    const orderId = listRes.body.data.items[0]._id;

    // Order creation must NOT change budget
    let overview = await request(app).get('/api/budget').set(adminHeaders);
    expect(overview.body.data.account.currentBalance).toBe(1000);

    // Quote order -> ₹190 (50g, 3h, 2 colours -> using 1 colour here: 50 + 70 + 36 = 156 -> 160; let's just check exact)
    const quoteRes = await request(app)
      .post(`/api/fabrication-orders/admin/${orderId}/quote`)
      .set(adminHeaders)
      .send({ estimatedWeightGrams: 50, estimatedPrintTimeHours: 3, estimatedPrintTimeMinutes: 0 });
    expect(quoteRes.status).toBe(200);
    const quotedAmount = quoteRes.body.data.item.quotedAmount;

    // Quoting must NOT change budget
    overview = await request(app).get('/api/budget').set(adminHeaders);
    expect(overview.body.data.account.currentBalance).toBe(1000);

    // Partial payment ₹100
    const part1 = await request(app)
      .post(`/api/fabrication-orders/admin/${orderId}/confirm-payment`)
      .set(adminHeaders)
      .send({ amount: 100, paymentReference: 'UPI-PART-1' });
    expect(part1.status).toBe(200);
    expect(part1.body.data.item.paymentStatus).toBe('partial');
    expect(part1.body.data.item.paidAmountPaise).toBe(10000);

    // Remaining payment
    const remaining = quotedAmount - 100;
    const part2 = await request(app)
      .post(`/api/fabrication-orders/admin/${orderId}/confirm-payment`)
      .set(adminHeaders)
      .send({ amount: remaining, paymentReference: 'UPI-PART-2' });
    expect(part2.status).toBe(200);
    expect(part2.body.data.item.paymentStatus).toBe('paid');
    expect(part2.body.data.item.paidAmountPaise).toBe(quotedAmount * 100);

    overview = await request(app).get('/api/budget').set(adminHeaders);
    expect(overview.body.data.account.currentBalance).toBe(1000 + quotedAmount);
    expect(overview.body.data.summary.orderIncome).toBe(quotedAmount);

    // Full refund reverses order income via debit transaction
    const refundRes = await request(app)
      .post(`/api/fabrication-orders/admin/${orderId}/refund`)
      .set(adminHeaders)
      .send({ amount: quotedAmount, reason: 'Print warped', paymentReference: 'REF-01' });
    expect(refundRes.status).toBe(200);
    expect(refundRes.body.data.item.paymentStatus).toBe('refunded');

    overview = await request(app).get('/api/budget').set(adminHeaders);
    expect(overview.body.data.account.currentBalance).toBe(1000);
    expect(overview.body.data.summary.orderIncome).toBe(0);
  });

  test('integrates reimbursement payout and reversal with budget ledger', async () => {
    const app = makeApp();
    const financeHeaders = {
      Authorization: 'Bearer t',
      'x-test-userid': '507f1f77bcf86cd799439088',
      'x-test-role': 'team_member',
      'x-test-subroles': 'finance_manager',
    };

    await request(app).post('/api/budget/initialize').set(financeHeaders).send({ openingBalance: 5000 });

    const MockReimb = require('../../src/models/Reimbursement');
    const reimb = await MockReimb.create({
      submittedBy: '507f1f77bcf86cd799439051',
      memberName: 'Member One',
      amount: 450,
      description: 'PLA Spool',
      status: 'finance_approved',
      billUrl: 'https://res.cloudinary.com/demo/bill.pdf',
    });

    // Approved reimbursement must NOT change budget
    let overview = await request(app).get('/api/budget').set(financeHeaders);
    expect(overview.body.data.account.currentBalance).toBe(5000);

    // Mark paid -> debits 450
    const payRes = await request(app)
      .post(`/api/reimbursements/${reimb._id}/pay`)
      .set(financeHeaders)
      .send({ paidDate: '2026-12-13', paymentReference: 'NEFT-100' });
    expect(payRes.status).toBe(200);

    overview = await request(app).get('/api/budget').set(financeHeaders);
    expect(overview.body.data.account.currentBalance).toBe(4550);
    expect(overview.body.data.summary.reimbursementExpenditure).toBe(450);

    // Reverse payout -> credits 450 back
    const revRes = await request(app)
      .post(`/api/reimbursements/${reimb._id}/reverse`)
      .set(financeHeaders)
      .send({ reason: 'Bank transfer bounced' });
    expect(revRes.status).toBe(200);

    overview = await request(app).get('/api/budget').set(financeHeaders);
    expect(overview.body.data.account.currentBalance).toBe(5000);
    expect(overview.body.data.summary.reimbursementExpenditure).toBe(0);
  });

  test('manages active/inactive colours, prevents duplicates, updates order colour & delivery date with history', async () => {
    const app = makeApp();
    const adminHeaders = { Authorization: 'Bearer t', 'x-test-role': 'admin' };

    // Add two colours
    const c1 = await request(app)
      .post('/api/fabrication-orders/admin/colours')
      .set(adminHeaders)
      .send({ name: 'Matte Black', hexCode: '#111111' });
    expect(c1.status).toBe(201);

    const dup = await request(app)
      .post('/api/fabrication-orders/admin/colours')
      .set(adminHeaders)
      .send({ name: 'matte black' });
    expect(dup.status).toBe(409);

    const c2 = await request(app)
      .post('/api/fabrication-orders/admin/colours')
      .set(adminHeaders)
      .send({ name: 'Signal Red', hexCode: '#ff0000' });
    expect(c2.status).toBe(201);

    // Submit order with Matte Black
    const orderRes = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Riya',
      customerPhone: '9876543210',
      customerEmail: 'riya@gmail.com',
      serviceType: '3d_printing',
      modelName: 'Arm',
      modelUrl: 'https://example.com/arm.stl',
      sizingMode: 'default',
      colourCount: 1,
      selectedColours: ['Matte Black'],
    });
    expect(orderRes.status).toBe(201);
    const adminList = await request(app).get('/api/fabrication-orders/admin').set(adminHeaders);
    const orderId = adminList.body.data.items[0]._id;
    const trackingToken = orderRes.body.data.trackingToken;

    // Deactivate Matte Black
    const deact = await request(app)
      .put(`/api/fabrication-orders/admin/colours/${c1.body.data.item._id}`)
      .set(adminHeaders)
      .send({ isActive: false });
    expect(deact.status).toBe(200);

    // Public colours endpoint returns only Signal Red
    const pubColours = await request(app).get('/api/fabrication-orders/colours');
    expect(pubColours.status).toBe(200);
    expect(pubColours.body.data.items.map((c) => c.name)).toEqual(['Signal Red']);

    // New order selecting inactive Matte Black is rejected
    const badOrder = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Riya',
      customerPhone: '9876543210',
      customerEmail: 'riya@gmail.com',
      serviceType: '3d_printing',
      modelName: 'Arm2',
      modelUrl: 'https://example.com/arm2.stl',
      sizingMode: 'default',
      colourCount: 1,
      selectedColours: ['Matte Black'],
    });
    expect(badOrder.status).toBe(400);

    // Existing order still shows Matte Black, and admin can change it to Signal Red
    const updateColour = await request(app)
      .put(`/api/fabrication-orders/admin/${orderId}/colour`)
      .set(adminHeaders)
      .send({ selectedColours: ['Signal Red'], note: 'Switched per customer request' });
    expect(updateColour.status).toBe(200);
    expect(updateColour.body.data.item.selectedColours).toEqual(['Signal Red']);

    // Delivery date update creates history entry and is visible on tracking
    const updateDate = await request(app)
      .put(`/api/fabrication-orders/admin/${orderId}/delivery-date`)
      .set(adminHeaders)
      .send({ estimatedDeliveryDate: '2026-12-25', reason: 'Holiday schedule' });
    expect(updateDate.status).toBe(200);

    const trackRes = await request(app).get(`/api/fabrication-orders/track/${trackingToken}`);
    expect(trackRes.status).toBe(200);
    expect(trackRes.body.data.order.selectedColours).toEqual(['Signal Red']);
    expect(trackRes.body.data.order.estimatedDeliveryDate).toContain('2026-12-25');
    expect(trackRes.body.data.order.deliveryDateHistory).toHaveLength(1);
    expect(trackRes.body.data.order.deliveryDateHistory[0].reason).toBe('Holiday schedule');
  });
});
