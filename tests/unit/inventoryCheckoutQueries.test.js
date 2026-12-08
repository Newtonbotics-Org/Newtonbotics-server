const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const { errorHandler } = require('../../src/middleware/errorHandler');

jest.mock('../../src/middleware/auth', () => ({
  verifyToken: (req, res, next) => {
    if (!req.headers.authorization) {
      return res.status(401).json({ success: false, message: 'Access token required' });
    }
    req.user = {
      id: req.headers['x-test-user-id'] || '507f1f77bcf86cd799439011',
      role: req.headers['x-test-role'] || 'team_member',
      subroles: req.headers['x-test-subroles'] ? req.headers['x-test-subroles'].split(',') : [],
      permissions: [],
    };
    next();
  },
  optionalAuth: (_req, _res, next) => next(),
  requireTeamMember: (_req, _res, next) => next(),
  requireAdmin: (_req, res) => res.status(403).json({ success: false }),
  requireAdminPageAccess: () => (_req, res) => res.status(403).json({ success: false }),
}));

jest.mock('../../src/models/Equipment', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  aggregate: jest.fn(),
}));
jest.mock('../../src/models/EquipmentCategory', () => ({}));
jest.mock('../../src/models/User', () => ({}));
jest.mock('../../src/services/emailService', () => ({
  sendInventoryCheckoutEmail: jest.fn(),
}));
jest.mock('../../src/utils/logger', () => ({
  logError: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const Equipment = require('../../src/models/Equipment');
const inventoryRouter = require('../../src/routes/inventory');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/inventory', inventoryRouter);
  app.use(errorHandler);
  return app;
}

describe('Optimized inventory checkout query endpoints', () => {
  const userId = '507f1f77bcf86cd799439011';
  const otherUserId = '507f1f77bcf86cd799439012';
  const equipmentId = '507f1f77bcf86cd799439021';
  const projectId = '507f1f77bcf86cd799439031';
  const checkoutId = '507f1f77bcf86cd799439041';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('GET /api/inventory/checkouts uses MongoDB aggregation with filters, sorting, and pagination without Equipment.find', async () => {
    Equipment.aggregate.mockResolvedValue([
      {
        metadata: [{ total: 3 }],
        items: [
          {
            _id: checkoutId,
            userId,
            projectId,
            status: 'project_use',
            quantity: 2,
            equipmentId,
            equipmentName: 'IMU Sensor',
          },
        ],
      },
    ]);

    const res = await request(createApp())
      .get(`/api/inventory/checkouts?equipmentId=${equipmentId}&userId=${userId}&projectId=${projectId}&status=project_use&limit=1&skip=1`)
      .set('Authorization', 'Bearer token');

    expect(res.status).toBe(200);
    expect(Equipment.find).not.toHaveBeenCalled();
    expect(Equipment.aggregate).toHaveBeenCalledTimes(1);

    const pipeline = Equipment.aggregate.mock.calls[0][0];
    expect(pipeline[0].$match).toEqual({
      'checkouts.0': { $exists: true },
      _id: new mongoose.Types.ObjectId(equipmentId),
      'checkouts.userId': new mongoose.Types.ObjectId(userId),
      'checkouts.projectId': new mongoose.Types.ObjectId(projectId),
      'checkouts.status': 'project_use',
    });
    expect(pipeline).toEqual(
      expect.arrayContaining([
        { $unwind: '$checkouts' },
        { $sort: { 'checkouts.checkoutDate': -1 } },
      ])
    );

    expect(res.body.data).toEqual({
      items: [
        expect.objectContaining({
          _id: checkoutId,
          equipmentId,
          equipmentName: 'IMU Sensor',
        }),
      ],
      pagination: {
        total: 3,
        limit: 1,
        skip: 1,
        hasMore: true,
      },
    });
  });

  test('GET /api/inventory/checkouts/my queries only the authenticated user checkouts via aggregation', async () => {
    Equipment.aggregate.mockResolvedValue([
      {
        metadata: [{ total: 1 }],
        items: [{ _id: checkoutId, userId, status: 'checked_out', equipmentId, equipmentName: 'Oscilloscope' }],
      },
    ]);

    const res = await request(createApp())
      .get('/api/inventory/checkouts/my?status=checked_out&limit=10&skip=0')
      .set('Authorization', 'Bearer token')
      .set('x-test-user-id', userId);

    expect(res.status).toBe(200);
    expect(Equipment.find).not.toHaveBeenCalled();
    expect(Equipment.aggregate).toHaveBeenCalledTimes(1);

    const pipeline = Equipment.aggregate.mock.calls[0][0];
    expect(pipeline[0].$match).toEqual({
      'checkouts.0': { $exists: true },
      'checkouts.userId': new mongoose.Types.ObjectId(userId),
      'checkouts.status': 'checked_out',
    });
    expect(res.body.data.pagination).toEqual({
      total: 1,
      limit: 10,
      skip: 0,
      hasMore: false,
    });
  });

  test('GET /api/inventory/checkouts/:checkoutId uses positional findOne projection and enforces ownership/role authorization', async () => {
    Equipment.findOne.mockResolvedValue({
      _id: equipmentId,
      name: 'Multimeter',
      checkouts: [
        {
          _id: checkoutId,
          userId: otherUserId,
          status: 'checked_out',
          quantity: 1,
          toObject() {
            return { _id: checkoutId, userId: otherUserId, status: 'checked_out', quantity: 1 };
          },
        },
      ],
    });

    // Non-owner regular team member -> 403
    const forbiddenRes = await request(createApp())
      .get(`/api/inventory/checkouts/${checkoutId}`)
      .set('Authorization', 'Bearer token')
      .set('x-test-user-id', userId);
    expect(forbiddenRes.status).toBe(403);
    expect(Equipment.find).not.toHaveBeenCalled();
    expect(Equipment.findOne).toHaveBeenCalledWith(
      { 'checkouts._id': new mongoose.Types.ObjectId(checkoutId) },
      { name: 1, categoryId: 1, 'checkouts.$': 1 }
    );

    // Owner -> 200
    const ownerRes = await request(createApp())
      .get(`/api/inventory/checkouts/${checkoutId}`)
      .set('Authorization', 'Bearer token')
      .set('x-test-user-id', otherUserId);
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.body.data.checkout).toEqual(
      expect.objectContaining({
        _id: checkoutId,
        equipmentId,
        equipmentName: 'Multimeter',
      })
    );

    // Inventory manager subrole -> 200
    const managerRes = await request(createApp())
      .get(`/api/inventory/checkouts/${checkoutId}`)
      .set('Authorization', 'Bearer token')
      .set('x-test-user-id', userId)
      .set('x-test-subroles', 'inventory_manager');
    expect(managerRes.status).toBe(200);
  });

  test('GET /api/inventory/checkouts/:checkoutId returns 404 for malformed or missing checkoutId without scanning collection', async () => {
    const badIdRes = await request(createApp())
      .get('/api/inventory/checkouts/not-an-object-id')
      .set('Authorization', 'Bearer token');
    expect(badIdRes.status).toBe(404);
    expect(Equipment.findOne).not.toHaveBeenCalled();

    Equipment.findOne.mockResolvedValue(null);
    const missingRes = await request(createApp())
      .get(`/api/inventory/checkouts/${checkoutId}`)
      .set('Authorization', 'Bearer token');
    expect(missingRes.status).toBe(404);
  });
});
