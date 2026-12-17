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
        lastName: 'Manager',
        fullName: 'Test Manager',
        role,
        subroles,
      };
      next();
    },
    optionalAuth: (req, _res, next) => next(),
  };
});

const mockOrders = [];

jest.mock('../../src/models/FabricationOrder', () => {
  const cloneDoc = (obj) => {
    const doc = {
      ...obj,
      auditHistory: Array.isArray(obj.auditHistory) ? [...obj.auditHistory] : [],
      filamentUsageByColour: Array.isArray(obj.filamentUsageByColour)
        ? obj.filamentUsageByColour.map((e) => ({ ...e }))
        : [],
      save: jest.fn(async () => {
        const idx = mockOrders.findIndex((o) => String(o._id) === String(doc._id));
        const plain = { ...doc };
        delete plain.save;
        if (idx >= 0) mockOrders[idx] = plain;
        else mockOrders.push(plain);
        return doc;
      }),
    };
    return doc;
  };

  return {
    SERVICE_TYPES: ['3d_printing', 'laser_engraving', 'doom_special'],
    ORDER_STATUSES: [
      'Pending Review',
      'Quoted / Waiting for Payment',
      'Payment Confirmed',
      'In Progress',
      'Ready for Pickup',
      'Completed',
      'Cancelled',
      'Rejected',
    ],
    find: jest.fn((query = {}) => {
      const filtered = mockOrders.filter((order) => {
        if (query.isDeleted && typeof query.isDeleted === 'object' && query.isDeleted.$ne === true) {
          if (order.isDeleted === true) return false;
        }
        if (query.serviceType && order.serviceType !== query.serviceType) return false;
        if (query.status && order.status !== query.status) return false;
        return true;
      });
      return {
        sort: jest.fn(() => ({
          limit: jest.fn(async () => filtered.map((o) => ({ ...o }))),
        })),
      };
    }),
    findById: jest.fn(async (id) => {
      const found = mockOrders.find((order) => String(order._id) === String(id));
      return found ? cloneDoc(found) : null;
    }),
    findOneAndUpdate: jest.fn(async (query = {}, update = {}) => {
      const idx = mockOrders.findIndex((order) => {
        if (query._id && String(order._id) !== String(query._id)) return false;
        if (query.isDeleted && typeof query.isDeleted === 'object' && query.isDeleted.$ne === true) {
          if (order.isDeleted === true) return false;
        }
        return true;
      });
      if (idx < 0) return null;
      const next = { ...mockOrders[idx], ...(update.$set || {}) };
      if (update.$push && update.$push.auditHistory) {
        next.auditHistory = [...(next.auditHistory || []), update.$push.auditHistory];
      }
      mockOrders[idx] = next;
      return cloneDoc(next);
    }),
    findOne: jest.fn(async (query = {}) => {
      const found = mockOrders.find((order) => {
        if (query._id && String(order._id) !== String(query._id)) return false;
        if (query.isDeleted && typeof query.isDeleted === 'object' && query.isDeleted.$ne === true) {
          if (order.isDeleted === true) return false;
        }
        return true;
      });
      return found ? cloneDoc(found) : null;
    }),
  };
});

jest.mock('../../src/models/PrintingColour', () => ({
  find: jest.fn(() => ({ sort: jest.fn(() => ({ lean: jest.fn(async () => []) })) })),
}));

const fabricationRouter = require('../../src/routes/fabricationOrders');
const { computeFilamentUsageSummary, isOrderExcludedFromFilamentTotals } = fabricationRouter;

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/fabrication-orders', fabricationRouter);
  app.use(errorHandler);
  return app;
}

describe('Filament usage tracking', () => {
  beforeEach(() => {
    mockOrders.length = 0;
  });

  test('computeFilamentUsageSummary counts only Completed non-deleted non-refunded orders and handles status transitions', () => {
    const inProgressOrder = {
      _id: '2',
      status: 'In Progress',
      paymentStatus: 'partial',
      isDeleted: false,
      filamentUsageByColour: [
        { colour: 'White', grams: 399.5 },
        { colour: 'Red', grams: 500 },
      ],
      totalFilamentUsedGrams: 899.5,
    };

    const orders = [
      {
        _id: '1',
        status: 'Completed',
        paymentStatus: 'paid',
        isDeleted: false,
        estimatedWeightGrams: 999, // pricing weight must NOT be confused with actual usage
        filamentUsageByColour: [
          { colour: 'Black', grams: 1200 },
          { colour: 'White', grams: 350.5 },
        ],
        totalFilamentUsedGrams: 1550.5,
      },
      inProgressOrder,
      {
        _id: '3',
        status: 'Pending Review',
        paymentStatus: 'unpaid',
        isDeleted: false,
        estimatedWeightGrams: 250,
        filamentUsageByColour: [],
        totalFilamentUsedGrams: null,
      },
      {
        _id: '4',
        status: 'Cancelled',
        paymentStatus: 'unpaid',
        isDeleted: false,
        filamentUsageByColour: [{ colour: 'Black', grams: 500 }],
        totalFilamentUsedGrams: 500,
      },
      {
        _id: '5',
        status: 'Rejected',
        paymentStatus: 'unpaid',
        isDeleted: false,
        filamentUsageByColour: [{ colour: 'Red', grams: 200 }],
        totalFilamentUsedGrams: 200,
      },
      {
        _id: '6',
        status: 'Completed',
        paymentStatus: 'refunded',
        isDeleted: false,
        filamentUsageByColour: [{ colour: 'Black', grams: 300 }],
        totalFilamentUsedGrams: 300,
      },
      {
        _id: '7',
        status: 'Completed',
        paymentStatus: 'paid',
        isDeleted: true,
        filamentUsageByColour: [{ colour: 'Black', grams: 400 }],
        totalFilamentUsedGrams: 400,
      },
    ];

    expect(isOrderExcludedFromFilamentTotals(inProgressOrder)).toBe(true);
    expect(isOrderExcludedFromFilamentTotals(orders[0])).toBe(false);

    // Initially only order 1 (Completed) is counted
    const beforeCompletion = computeFilamentUsageSummary(orders);
    expect(beforeCompletion.totalGrams).toBe(1550.5);
    expect(beforeCompletion.totalKilograms).toBe(1.5505);
    expect(beforeCompletion.recordedOrdersCount).toBe(1);
    expect(beforeCompletion.byColour).toEqual([
      { colour: 'Black', grams: 1200, kilograms: 1.2 },
      { colour: 'White', grams: 350.5, kilograms: 0.3505 },
    ]);

    // When order 2 transitions to Completed, its already-recorded usage is included
    inProgressOrder.status = 'Completed';
    const afterCompletion = computeFilamentUsageSummary(orders);
    expect(afterCompletion.totalGrams).toBe(2450);
    expect(afterCompletion.totalKilograms).toBe(2.45);
    expect(afterCompletion.recordedOrdersCount).toBe(2);
    expect(afterCompletion.byColour).toEqual([
      { colour: 'Black', grams: 1200, kilograms: 1.2 },
      { colour: 'White', grams: 750, kilograms: 0.75 },
      { colour: 'Red', grams: 500, kilograms: 0.5 },
    ]);

    // If reopened / moved away from Completed, its usage is excluded again
    inProgressOrder.status = 'In Progress';
    const afterReopen = computeFilamentUsageSummary(orders);
    expect(afterReopen.totalGrams).toBe(1550.5);
    expect(afterReopen.recordedOrdersCount).toBe(1);
  });

  test('PUT /admin/:id/filament-usage records multi-colour usage for authorized managers without changing pricing', async () => {
    const orderId = new mongoose.Types.ObjectId().toString();
    mockOrders.push({
      _id: orderId,
      orderReference: 'NB-3DP-1001',
      serviceType: '3d_printing',
      status: 'In Progress',
      paymentStatus: 'paid',
      estimatedWeightGrams: 80,
      quotedAmount: 270,
      selectedColours: ['Black', 'Red'],
      filamentUsageByColour: [],
      totalFilamentUsedGrams: null,
      isDeleted: false,
      auditHistory: [],
    });

    const app = buildApp();
    const res = await request(app)
      .put(`/api/fabrication-orders/admin/${orderId}/filament-usage`)
      .set('Authorization', 'Bearer token')
      .set('x-test-role', 'team_member')
      .set('x-test-subroles', 'finance_manager')
      .send({
        entries: [
          { colour: 'Black', grams: 62.5 },
          { colour: 'Red', grams: 24.25 },
        ],
        note: 'Measured on scale',
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.item.totalFilamentUsedGrams).toBe(86.75);
    expect(res.body.data.item.filamentUsageByColour).toEqual([
      { colour: 'Black', grams: 62.5 },
      { colour: 'Red', grams: 24.25 },
    ]);
    expect(res.body.data.item.quotedAmount).toBe(270);
    expect(res.body.data.item.estimatedWeightGrams).toBe(80);
    expect(res.body.data.item.auditHistory[0].action).toBe('filament_usage_updated');
  });

  test('PUT /admin/:id/filament-usage enforces RBAC and validates non-negative, unique colours, and service type', async () => {
    const orderId = new mongoose.Types.ObjectId().toString();
    const engravingId = new mongoose.Types.ObjectId().toString();
    mockOrders.push(
      {
        _id: orderId,
        orderReference: 'NB-3DP-1002',
        serviceType: '3d_printing',
        status: 'Pending Review',
        isDeleted: false,
        auditHistory: [],
      },
      {
        _id: engravingId,
        orderReference: 'NB-ENG-2001',
        serviceType: 'laser_engraving',
        status: 'Pending Review',
        isDeleted: false,
        auditHistory: [],
      }
    );

    const app = buildApp();

    const forbidden = await request(app)
      .put(`/api/fabrication-orders/admin/${orderId}/filament-usage`)
      .set('Authorization', 'Bearer token')
      .set('x-test-role', 'team_member')
      .set('x-test-subroles', 'event_manager')
      .send({ entries: [{ colour: 'Black', grams: 50 }] });
    expect(forbidden.status).toBe(403);

    const negative = await request(app)
      .put(`/api/fabrication-orders/admin/${orderId}/filament-usage`)
      .set('Authorization', 'Bearer token')
      .set('x-test-role', 'admin')
      .send({ entries: [{ colour: 'Black', grams: -5 }] });
    expect(negative.status).toBe(400);

    const duplicate = await request(app)
      .put(`/api/fabrication-orders/admin/${orderId}/filament-usage`)
      .set('Authorization', 'Bearer token')
      .set('x-test-role', 'team_member')
      .set('x-test-subroles', 'lab_president')
      .send({
        entries: [
          { colour: 'Black', grams: 20 },
          { colour: 'black', grams: 30 },
        ],
      });
    expect(duplicate.status).toBe(400);

    const engraving = await request(app)
      .put(`/api/fabrication-orders/admin/${engravingId}/filament-usage`)
      .set('Authorization', 'Bearer token')
      .set('x-test-role', 'team_member')
      .set('x-test-subroles', 'lab_vice_president')
      .send({ entries: [{ colour: 'Black', grams: 20 }] });
    expect(engraving.status).toBe(400);
  });

  test('GET /admin includes filamentSummary computed from active non-excluded orders', async () => {
    mockOrders.push(
      {
        _id: new mongoose.Types.ObjectId().toString(),
        orderReference: 'NB-DOOM-1',
        serviceType: 'doom_special',
        status: 'Completed',
        paymentStatus: 'paid',
        isDeleted: false,
        filamentUsageByColour: [{ colour: 'Silver', grams: 310 }],
        totalFilamentUsedGrams: 310,
      },
      {
        _id: new mongoose.Types.ObjectId().toString(),
        orderReference: 'NB-3DP-2',
        serviceType: '3d_printing',
        status: 'Pending Review',
        paymentStatus: 'unpaid',
        isDeleted: false,
        filamentUsageByColour: [],
        totalFilamentUsedGrams: null,
      }
    );

    const app = buildApp();
    const res = await request(app)
      .get('/api/fabrication-orders/admin')
      .set('Authorization', 'Bearer token')
      .set('x-test-role', 'admin');

    expect(res.status).toBe(200);
    expect(res.body.data.filamentSummary.totalGrams).toBe(310);
    expect(res.body.data.filamentSummary.totalKilograms).toBe(0.31);
    expect(res.body.data.filamentSummary.recordedOrdersCount).toBe(1);
  });

  test('Recording usage on an already-Completed Doom Special order immediately updates GET /admin filamentSummary', async () => {
    const orderId = new mongoose.Types.ObjectId().toString();
    mockOrders.push({
      _id: orderId,
      orderReference: 'NB-DOOM-225',
      serviceType: 'doom_special',
      status: 'Completed',
      paymentStatus: 'paid',
      isDeleted: false,
      filamentUsageByColour: [],
      totalFilamentUsedGrams: null,
      auditHistory: [],
    });

    const app = buildApp();

    const saveRes = await request(app)
      .put(`/api/fabrication-orders/admin/${orderId}/filament-usage`)
      .set('Authorization', 'Bearer token')
      .set('x-test-role', 'admin')
      .send({ entries: [{ colour: 'Silver', grams: 225.18 }] });

    expect(saveRes.status).toBe(200);
    expect(saveRes.body.data.item.totalFilamentUsedGrams).toBe(225.18);

    const listRes = await request(app)
      .get('/api/fabrication-orders/admin')
      .set('Authorization', 'Bearer token')
      .set('x-test-role', 'admin');

    expect(listRes.status).toBe(200);
    expect(listRes.body.data.filamentSummary.totalGrams).toBe(225.18);
    expect(listRes.body.data.filamentSummary.byColour).toEqual([
      { colour: 'Silver', grams: 225.18, kilograms: 0.22518 },
    ]);
  });
});
