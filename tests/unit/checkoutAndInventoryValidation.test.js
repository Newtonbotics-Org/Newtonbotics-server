const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const { errorHandler } = require('../../src/middleware/errorHandler');
const auth = require('../../src/middleware/auth');
const Equipment = require('../../src/models/Equipment');
const User = require('../../src/models/User');
const Project = require('../../src/models/Project');

const userAId = '507f1f77bcf86cd799439011';
const userBId = '507f1f77bcf86cd799439022';
const equipId = '507f1f77bcf86cd799439055';
const checkoutId = '507f1f77bcf86cd799439066';
const projectId = '507f1f77bcf86cd799439077';

jest.spyOn(auth, 'verifyToken').mockImplementation((req, res, next) => {
  if (!req.headers.authorization) {
    return res.status(401).json({ success: false, error: { message: 'Authentication required' } });
  }
  const permissions = req.headers['x-test-permissions']
    ? String(req.headers['x-test-permissions']).split(',').map((p) => p.trim()).filter(Boolean)
    : [];
  const subroles = req.headers['x-test-subroles']
    ? String(req.headers['x-test-subroles']).split(',').map((p) => p.trim()).filter(Boolean)
    : [];
  req.user = {
    id: req.headers['x-test-user-id'] || userAId,
    role: req.headers['x-test-role'] || 'team_member',
    email: 'member@example.com',
    firstName: 'Test',
    lastName: 'Member',
    permissions,
    subroles,
  };
  next();
});

jest.mock('../../src/models/Equipment', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
  updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
}));

jest.mock('../../src/models/User', () => ({
  findById: jest.fn(),
}));

jest.mock('../../src/models/Project', () => ({
  findById: jest.fn(),
}));

jest.mock('../../src/services/emailService', () => ({
  sendInventoryCheckoutEmail: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  logError: jest.fn(),
}));

const inventoryRouter = require('../../src/routes/inventory');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/inventory', inventoryRouter);
  app.use(errorHandler);
  return app;
}

describe('BUG-10: Checkout and return validation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    User.findById.mockReturnValue({
      select: jest.fn().mockResolvedValue({
        _id: userAId,
        firstName: 'Test',
        lastName: 'Member',
        email: 'member@example.com',
      }),
    });
    Project.findById.mockReturnValue({
      select: jest.fn().mockResolvedValue({ _id: projectId, title: 'Rover' }),
    });
    Equipment.findOne.mockReturnValue({
      select: jest.fn().mockResolvedValue(null),
    });
  });

  it.each([
    ['post', `/api/inventory/equipment/${equipId}/checkout`],
    ['post', `/api/inventory/equipment/${equipId}/urgent-checkout`],
    ['put', `/api/inventory/equipment/${equipId}/return`],
  ])('rejects unauthenticated %s %s with 401', async (method, url) => {
    const res = await request(createApp())[method](url).send({ quantity: 1 });
    expect(res.status).toBe(401);
  });

  it('rejects invalid equipmentId on checkout, urgent-checkout, and return with 400', async () => {
    const app = createApp();
    const res1 = await request(app)
      .post('/api/inventory/equipment/not-an-id/checkout')
      .set('Authorization', 'Bearer token')
      .send({ quantity: 1 });
    const res2 = await request(app)
      .post('/api/inventory/equipment/not-an-id/urgent-checkout')
      .set('Authorization', 'Bearer token')
      .send({ quantity: 1 });
    const res3 = await request(app)
      .put('/api/inventory/equipment/not-an-id/return')
      .set('Authorization', 'Bearer token')
      .send({ quantity: 1 });

    expect(res1.status).toBe(400);
    expect(res2.status).toBe(400);
    expect(res3.status).toBe(400);
  });

  it.each([0, -1, 1.5, '1.5', '', null, true])(
    'rejects invalid checkout quantity %p on normal and urgent checkout with 400',
    async (badQuantity) => {
      const app = createApp();
      const normalRes = await request(app)
        .post(`/api/inventory/equipment/${equipId}/checkout`)
        .set('Authorization', 'Bearer token')
        .send({ quantity: badQuantity });
      const urgentRes = await request(app)
        .post(`/api/inventory/equipment/${equipId}/urgent-checkout`)
        .set('Authorization', 'Bearer token')
        .send({ quantity: badQuantity });

      expect(normalRes.status).toBe(400);
      expect(urgentRes.status).toBe(400);
      expect(Equipment.findOneAndUpdate).not.toHaveBeenCalled();
    }
  );

  it('rejects normal checkout when requested quantity exceeds available stock', async () => {
    Equipment.findOneAndUpdate.mockResolvedValue(null);
    Equipment.findById.mockReturnValue({
      select: jest.fn().mockResolvedValue({ _id: equipId, currentQuantity: 2 }),
    });

    const res = await request(createApp())
      .post(`/api/inventory/equipment/${equipId}/checkout`)
      .set('Authorization', 'Bearer token')
      .send({ quantity: 5 });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/insufficient quantity/i);
  });

  it('rejects unauthorized userId impersonation on normal checkout (403) and derives session userId on urgent checkout', async () => {
    Equipment.findById.mockReturnValue({
      select: jest.fn().mockResolvedValue({ _id: equipId, currentQuantity: 1 }),
    });
    Equipment.findOneAndUpdate.mockResolvedValue({
      _id: equipId,
      name: 'Motor',
      currentQuantity: 0,
      minQuantity: 1,
      status: 'out_of_stock',
    });

    const app = createApp();
    const normalRes = await request(app)
      .post(`/api/inventory/equipment/${equipId}/checkout`)
      .set('Authorization', 'Bearer token')
      .set('x-test-user-id', userAId)
      .set('x-test-role', 'team_member')
      .send({ quantity: 1, userId: userBId });

    const urgentRes = await request(app)
      .post(`/api/inventory/equipment/${equipId}/urgent-checkout`)
      .set('Authorization', 'Bearer token')
      .set('x-test-user-id', userAId)
      .set('x-test-role', 'team_member')
      .send({ quantity: 1, userId: userBId });

    expect(normalRes.status).toBe(403);
    expect(urgentRes.status).toBe(201);
    expect(Equipment.findOneAndUpdate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        $push: {
          checkouts: expect.objectContaining({ userId: userAId }),
        },
      }),
      expect.anything()
    );
  });

  it('allows inventory_manager to checkout on behalf of another user on both normal and urgent checkout', async () => {
    User.findById.mockReturnValue({
      select: jest.fn().mockResolvedValue({
        _id: userBId,
        firstName: 'Other',
        lastName: 'Member',
        email: 'other@example.com',
      }),
    });
    Equipment.findById.mockReturnValue({
      select: jest.fn().mockResolvedValue({ _id: equipId, currentQuantity: 1 }),
    });
    Equipment.findOneAndUpdate.mockResolvedValue({
      _id: equipId,
      name: 'Oscilloscope',
      currentQuantity: 0,
      minQuantity: 1,
      status: 'out_of_stock',
    });

    const app = createApp();
    const normalRes = await request(app)
      .post(`/api/inventory/equipment/${equipId}/checkout`)
      .set('Authorization', 'Bearer token')
      .set('x-test-user-id', userAId)
      .set('x-test-role', 'team_member')
      .set('x-test-subroles', 'inventory_manager')
      .send({ quantity: 1, userId: userBId });

    expect(normalRes.status).toBe(201);
    expect(normalRes.body.data.checkout.userId).toBe(userBId);

    const urgentRes = await request(app)
      .post(`/api/inventory/equipment/${equipId}/urgent-checkout`)
      .set('Authorization', 'Bearer token')
      .set('x-test-user-id', userAId)
      .set('x-test-role', 'team_member')
      .set('x-test-subroles', 'inventory_manager')
      .send({ quantity: 3, userId: userBId });

    expect(urgentRes.status).toBe(201);
    expect(urgentRes.body.data.fulfilledQuantity).toBe(1);
    expect(urgentRes.body.data.overdrawnQuantity).toBe(2);
  });

  it('prevents duplicate stock decrement when Idempotency-Key is retried', async () => {
    Equipment.findOne.mockReturnValue({
      select: jest.fn().mockResolvedValue({
        _id: equipId,
        name: 'Motor',
        currentQuantity: 4,
        checkouts: [
          {
            _id: checkoutId,
            userId: userAId,
            userNameSnapshot: 'Test Member',
            quantity: 2,
            checkoutDate: new Date(),
            status: 'checked_out',
            idempotencyKey: 'req-123',
          },
        ],
      }),
    });

    const res = await request(createApp())
      .post(`/api/inventory/equipment/${equipId}/checkout`)
      .set('Authorization', 'Bearer token')
      .set('Idempotency-Key', 'req-123')
      .send({ quantity: 2 });

    expect(res.status).toBe(200);
    expect(res.body.data.equipment.currentQuantity).toBe(4);
    expect(Equipment.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, '1.5', '', null, true])(
    'rejects invalid return quantity %p with 400',
    async (badQuantity) => {
      const res = await request(createApp())
        .put(`/api/inventory/equipment/${equipId}/return`)
        .set('Authorization', 'Bearer token')
        .send({ checkoutId, quantity: badQuantity });

      expect(res.status).toBe(400);
      expect(Equipment.findOneAndUpdate).not.toHaveBeenCalled();
    }
  );

  it('rejects return quantity exceeding outstanding checkout quantity with 400', async () => {
    Equipment.findById.mockResolvedValue({
      _id: equipId,
      currentQuantity: 1,
      checkouts: [
        {
          _id: checkoutId,
          userId: userAId,
          quantity: 2,
          status: 'checked_out',
        },
      ],
    });

    const res = await request(createApp())
      .put(`/api/inventory/equipment/${equipId}/return`)
      .set('Authorization', 'Bearer token')
      .set('x-test-role', 'admin')
      .send({ checkoutId, quantity: 3 });

    expect(res.status).toBe(400);
    expect(Equipment.findOneAndUpdate).not.toHaveBeenCalled();
  });
});
