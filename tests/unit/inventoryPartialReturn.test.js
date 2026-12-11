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
      id: '507f1f77bcf86cd799439011',
      role: 'team_member',
      subroles: ['inventory_manager'],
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
  findById: jest.fn(),
  findOneAndUpdate: jest.fn(),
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

const EQUIPMENT_ID = '507f1f77bcf86cd799439055';
const CHECKOUT_ID = '507f1f77bcf86cd799439066';
const PROJECT_ID = '507f1f77bcf86cd799439077';

function makeCheckout(overrides = {}) {
  const data = {
    _id: CHECKOUT_ID,
    userId: '507f1f77bcf86cd799439011',
    projectId: PROJECT_ID,
    quantity: 5,
    status: 'checked_out',
    checkoutDate: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
  return {
    ...data,
    toObject() {
      return {
        _id: this._id,
        userId: this.userId,
        projectId: this.projectId,
        quantity: this.quantity,
        status: this.status,
        checkoutDate: this.checkoutDate,
        actualReturnDate: this.actualReturnDate,
        returnNotes: this.returnNotes,
        returnedBy: this.returnedBy,
      };
    },
  };
}

function makeEquipment(checkout, currentQuantity = 10) {
  return {
    _id: EQUIPMENT_ID,
    name: 'Servo Motor',
    currentQuantity,
    checkouts: [checkout],
  };
}

function wireAtomicMock(equipment) {
  Equipment.findById.mockImplementation(async (id) => (id === equipment._id ? equipment : null));
  Equipment.findOneAndUpdate.mockImplementation(async (filter, update) => {
    if (filter._id !== equipment._id) return null;

    if (filter.checkouts?.$elemMatch) {
      const m = filter.checkouts.$elemMatch;
      const idx = equipment.checkouts.findIndex(
        (c) =>
          String(c._id) === String(m._id) &&
          m.status.$in.includes(c.status) &&
          c.quantity === m.quantity
      );
      if (idx === -1) return null;

      if (update.$inc?.currentQuantity) equipment.currentQuantity += update.$inc.currentQuantity;
      if (update.$inc?.['checkouts.$.quantity']) equipment.checkouts[idx].quantity += update.$inc['checkouts.$.quantity'];
      if (update.$set) {
        if (update.$set['checkouts.$.status']) equipment.checkouts[idx].status = update.$set['checkouts.$.status'];
        if (update.$set['checkouts.$.actualReturnDate']) equipment.checkouts[idx].actualReturnDate = update.$set['checkouts.$.actualReturnDate'];
        if (update.$set['checkouts.$.returnNotes'] !== undefined) equipment.checkouts[idx].returnNotes = update.$set['checkouts.$.returnNotes'];
        if (update.$set['checkouts.$.returnedBy']) equipment.checkouts[idx].returnedBy = update.$set['checkouts.$.returnedBy'];
      }
      return equipment;
    }

    if (update.$push?.checkouts) {
      equipment.checkouts.push(update.$push.checkouts);
      return equipment;
    }

    return null;
  });
}

describe('PUT /api/inventory/equipment/:id/return partial & full return status handling', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(mongoose, 'startSession').mockResolvedValue({
      withTransaction: jest.fn(async (cb) => cb()),
      endSession: jest.fn(async () => undefined),
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('preserves project_use status on remaining checkout record during partial return', async () => {
    const checkout = makeCheckout({ status: 'project_use', quantity: 5 });
    const equipment = makeEquipment(checkout, 10);
    wireAtomicMock(equipment);

    const res = await request(createApp())
      .put(`/api/inventory/equipment/${EQUIPMENT_ID}/return`)
      .set('Authorization', 'Bearer token')
      .send({ checkoutId: CHECKOUT_ID, quantity: 2, returnNotes: 'Returned 2 units' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.checkout.status).toBe('returned');
    expect(res.body.data.checkout.returnedQuantity).toBe(2);
    expect(equipment.currentQuantity).toBe(12);

    expect(equipment.checkouts).toHaveLength(2);
    expect(equipment.checkouts[0].status).toBe('returned');
    expect(equipment.checkouts[1]).toEqual(
      expect.objectContaining({
        projectId: PROJECT_ID,
        quantity: 3,
        status: 'project_use',
        actualReturnDate: undefined,
        returnNotes: undefined,
        returnedBy: undefined,
      })
    );
    expect(equipment.checkouts[1]._id).toBeDefined();
  });

  test('marks remaining checkout record as checked_out during partial return of standard checkout', async () => {
    const checkout = makeCheckout({ status: 'checked_out', quantity: 4, projectId: undefined });
    const equipment = makeEquipment(checkout, 6);
    wireAtomicMock(equipment);

    const res = await request(createApp())
      .put(`/api/inventory/equipment/${EQUIPMENT_ID}/return`)
      .set('Authorization', 'Bearer token')
      .send({ checkoutId: CHECKOUT_ID, quantity: 1 });

    expect(res.status).toBe(200);
    expect(equipment.currentQuantity).toBe(7);
    expect(equipment.checkouts).toHaveLength(2);
    expect(equipment.checkouts[0].status).toBe('returned');
    expect(equipment.checkouts[1].status).toBe('checked_out');
    expect(equipment.checkouts[1].quantity).toBe(3);
  });

  test('marks checkout as returned with no remaining record on full return', async () => {
    const checkout = makeCheckout({ status: 'project_use', quantity: 3 });
    const equipment = makeEquipment(checkout, 7);
    wireAtomicMock(equipment);

    const res = await request(createApp())
      .put(`/api/inventory/equipment/${EQUIPMENT_ID}/return`)
      .set('Authorization', 'Bearer token')
      .send({ checkoutId: CHECKOUT_ID, quantity: 3 });

    expect(res.status).toBe(200);
    expect(res.body.data.checkout.status).toBe('returned');
    expect(res.body.data.checkout.returnedQuantity).toBe(3);
    expect(equipment.currentQuantity).toBe(10);
    expect(equipment.checkouts).toHaveLength(1);
    expect(equipment.checkouts[0].status).toBe('returned');
  });
});
