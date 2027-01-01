const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { errorHandler } = require('../../src/middleware/errorHandler');
const {
  PROTECTED_ORDER_STATUSES,
  buildExpiredUnpaidFilter,
  cleanupExpiredUnpaidOrders,
} = require('../../src/services/fabricationOrderExpiryService');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-expiry';

const mockOrders = [
  {
    _id: '507f1f77bcf86cd799439101',
    orderReference: 'NB-3DP-OLD-UNPAID',
    serviceType: '3d_printing',
    status: 'Awaiting Payment',
    paymentStatus: 'unpaid',
    paidAmountPaise: 0,
    payments: [],
    paymentReference: '',
    completedAt: null,
    isDeleted: false,
    createdAt: new Date('2026-11-01T00:00:00.000Z'),
  },
];

const mockFind = jest.fn();
const mockCountDocuments = jest.fn();
const mockFindOneAndUpdate = jest.fn();

jest.mock('../../src/models/FabricationOrder', () => {
  const Model = {
    ORDER_STATUSES: [
      'Pending Review',
      'Awaiting Payment',
      'Payment Received',
      'Processing',
      'Completed',
      'Rejected',
      'Cancelled',
    ],
    SERVICE_TYPES: ['3d_printing', 'laser_engraving', 'doom_special'],
    find: (...args) => mockFind(...args),
    countDocuments: (...args) => mockCountDocuments(...args),
    findOneAndUpdate: (...args) => mockFindOneAndUpdate(...args),
  };
  return Model;
});

jest.mock('../../src/models/PrintingColour', () => ({
  find: jest.fn(() => ({ sort: jest.fn(() => ({ lean: jest.fn().mockResolvedValue([]) })) })),
}));
jest.mock('../../src/models/AdminSettings', () => ({
  findOne: jest.fn().mockResolvedValue(null),
}));
jest.mock('../../src/models/Subrole', () => ({
  find: jest.fn(() => ({ select: jest.fn().mockResolvedValue([]) })),
}));
jest.mock('../../src/models/User', () => ({
  findById: jest.fn(() => ({
    select: jest.fn().mockResolvedValue({
      _id: '507f1f77bcf86cd799439001',
      email: 'fab@gmail.com',
      role: 'team_member',
      subroles: ['fabrication_manager'],
      permissions: [],
      isActive: true,
    }),
  })),
}));

const fabricationRouter = require('../../src/routes/fabricationOrders');

function makeChain(rows) {
  const chain = {
    select: jest.fn(() => chain),
    sort: jest.fn(() => chain),
    skip: jest.fn(() => chain),
    limit: jest.fn(() => chain),
    lean: jest.fn().mockResolvedValue(rows),
    then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
  };
  return chain;
}

describe('Unpaid 30-day order expiry & Admin All-Time pagination', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFind.mockImplementation(() => makeChain(mockOrders));
    mockCountDocuments.mockResolvedValue(1);
  });

  test('buildExpiredUnpaidFilter strictly excludes paid, partial, under-review, and completed orders', () => {
    const cutoff = new Date('2026-12-02T00:00:00.000Z');
    const filter = buildExpiredUnpaidFilter(cutoff);

    expect(filter.paymentStatus).toBe('unpaid');
    expect(filter.paidAmountPaise).toEqual({ $not: { $gt: 0 } });
    expect(filter.payments).toEqual({ $size: 0 });
    expect(filter.completedAt).toBeNull();
    expect(filter.status.$nin).toEqual(PROTECTED_ORDER_STATUSES);
    expect(filter.serviceType.$in).toEqual(['3d_printing', 'laser_engraving', 'doom_special']);
  });

  test('dry-run reports expired unpaid orders without modifying database', async () => {
    const report = await cleanupExpiredUnpaidOrders({
      dryRun: true,
      now: new Date('2027-01-01T00:00:00.000Z'),
    });

    expect(report.dryRun).toBe(true);
    expect(report.eligibleCount).toBe(1);
    expect(report.deletedCount).toBe(0);
    expect(report.orders[0].orderReference).toBe('NB-3DP-OLD-UNPAID');
    expect(mockFindOneAndUpdate).not.toHaveBeenCalled();
  });

  test('live cleanup atomically rechecks eligibility and skips orders paid concurrently', async () => {
    mockFindOneAndUpdate
      .mockResolvedValueOnce({ _id: mockOrders[0]._id, isDeleted: true })
      .mockResolvedValueOnce(null);

    mockFind.mockImplementation(() =>
      makeChain([
        mockOrders[0],
        { ...mockOrders[0], _id: '507f1f77bcf86cd799439102', orderReference: 'NB-3DP-CONCURRENT-PAID' },
      ])
    );

    const result = await cleanupExpiredUnpaidOrders({
      dryRun: false,
      now: new Date('2027-01-01T00:00:00.000Z'),
    });

    expect(result.dryRun).toBe(false);
    expect(result.eligibleCount).toBe(2);
    expect(result.deletedCount).toBe(1);
    expect(result.skippedCount).toBe(1);
    expect(result.deletedReferences).toEqual(['NB-3DP-OLD-UNPAID']);
  });

  test('GET /admin returns pagination metadata and /admin/expiry-dry-run works for fabrication_manager', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/fabrication-orders', fabricationRouter);
    app.use(errorHandler);

    const token = jwt.sign({ sub: '507f1f77bcf86cd799439001', type: 'access' }, process.env.JWT_SECRET);

    const listRes = await request(app)
      .get('/api/fabrication-orders/admin?page=1&limit=25')
      .set('Authorization', `Bearer ${token}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.pagination).toEqual({
      page: 1,
      limit: 25,
      total: 1,
      totalPages: 1,
      hasMore: false,
    });

    const dryRunRes = await request(app)
      .get('/api/fabrication-orders/admin/expiry-dry-run')
      .set('Authorization', `Bearer ${token}`);
    expect(dryRunRes.status).toBe(200);
    expect(dryRunRes.body.data.dryRun).toBe(true);
    expect(dryRunRes.body.data.eligibleCount).toBe(1);
  });
});
