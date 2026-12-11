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
      firstName: 'Ada',
      lastName: 'Lovelace',
      email: 'ada@example.com',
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
  logError: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const Equipment = require('../../src/models/Equipment');
const User = require('../../src/models/User');
const Project = require('../../src/models/Project');
const inventoryRouter = require('../../src/routes/inventory');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/inventory', inventoryRouter);
  app.use(errorHandler);
  return app;
}

function makeChain(doc) {
  return {
    select: jest.fn().mockResolvedValue(doc),
  };
}

function createAtomicEquipmentStore(initial) {
  const state = {
    _id: initial._id,
    name: initial.name || 'LiDAR Sensor',
    currentQuantity: initial.currentQuantity,
    checkouts: (initial.checkouts || []).map((c) => ({
      ...c,
      toObject() {
        return { ...this };
      },
    })),
  };

  Equipment.findById.mockImplementation((id) => {
    const doc = id === state._id ? state : null;
    // Yield a tick so concurrent requests interleave between initial read and atomic update
    const delayed = new Promise((resolve) => setImmediate(() => resolve(doc ? { ...state, checkouts: state.checkouts.map((c) => ({ ...c, toObject: c.toObject })) } : null)));
    return {
      select: jest.fn().mockResolvedValue(doc ? { ...state } : null),
      then(resolve, reject) {
        return delayed.then(resolve, reject);
      },
    };
  });

  Equipment.findOneAndUpdate.mockImplementation(async (filter, update) => {
    if (filter._id !== state._id) return null;

    // Checkout atomic guard: currentQuantity >= quantity
    if (filter.currentQuantity?.$gte !== undefined) {
      if (state.currentQuantity < filter.currentQuantity.$gte) return null;
      if (update.$inc?.currentQuantity) state.currentQuantity += update.$inc.currentQuantity;
      if (update.$push?.checkouts) {
        const entry = {
          ...update.$push.checkouts,
          toObject() {
            return { ...this };
          },
        };
        state.checkouts.push(entry);
      }
      return { ...state };
    }

    // Return atomic guard: checkouts.$elemMatch
    if (filter.checkouts?.$elemMatch) {
      const m = filter.checkouts.$elemMatch;
      const idx = state.checkouts.findIndex(
        (c) =>
          String(c._id) === String(m._id) &&
          m.status.$in.includes(c.status) &&
          c.quantity === m.quantity
      );
      if (idx === -1) return null;

      if (update.$inc?.currentQuantity) state.currentQuantity += update.$inc.currentQuantity;
      if (update.$inc?.['checkouts.$.quantity']) state.checkouts[idx].quantity += update.$inc['checkouts.$.quantity'];
      if (update.$set) {
        if (update.$set['checkouts.$.status']) state.checkouts[idx].status = update.$set['checkouts.$.status'];
        if (update.$set['checkouts.$.actualReturnDate']) state.checkouts[idx].actualReturnDate = update.$set['checkouts.$.actualReturnDate'];
        if (update.$set['checkouts.$.returnNotes'] !== undefined) state.checkouts[idx].returnNotes = update.$set['checkouts.$.returnNotes'];
        if (update.$set['checkouts.$.returnedBy']) state.checkouts[idx].returnedBy = update.$set['checkouts.$.returnedBy'];
      }
      return { ...state };
    }

    if (update.$push?.checkouts) {
      state.checkouts.push({
        ...update.$push.checkouts,
        toObject() {
          return { ...this };
        },
      });
      return { ...state };
    }

    return null;
  });

  return state;
}

const EQ_1 = '507f1f77bcf86cd799439101';
const EQ_2 = '507f1f77bcf86cd799439102';
const EQ_3 = '507f1f77bcf86cd799439103';
const EQ_4 = '507f1f77bcf86cd799439104';
const EQ_4B = '507f1f77bcf86cd799439105';
const EQ_5 = '507f1f77bcf86cd799439106';
const CHK_1 = '507f1f77bcf86cd799439201';
const CHK_1B = '507f1f77bcf86cd799439202';
const CHK_2 = '507f1f77bcf86cd799439203';
const PROJ_1 = '507f1f77bcf86cd799439301';

describe('Inventory checkout & return concurrency protection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    User.findById.mockReturnValue(makeChain({ _id: '507f1f77bcf86cd799439011', firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com' }));
    Project.findById.mockReturnValue(makeChain({ _id: PROJ_1, title: 'Rover' }));
    jest.spyOn(mongoose, 'startSession').mockResolvedValue({
      withTransaction: jest.fn(async (cb) => cb()),
      endSession: jest.fn(async () => undefined),
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('normal checkout decrements stock and records project_use when projectId is supplied', async () => {
    const state = createAtomicEquipmentStore({ _id: EQ_1, currentQuantity: 10 });
    const res = await request(createApp())
      .post(`/api/inventory/equipment/${EQ_1}/checkout`)
      .set('Authorization', 'Bearer token')
      .send({ quantity: 3, projectId: PROJ_1 });

    expect(res.status).toBe(201);
    expect(res.body.data.checkout.status).toBe('project_use');
    expect(res.body.data.equipment.currentQuantity).toBe(7);
    expect(state.currentQuantity).toBe(7);
    expect(state.checkouts).toHaveLength(1);
  });

  test('rejects checkout with 400 when stock is insufficient without modifying stock', async () => {
    const state = createAtomicEquipmentStore({ _id: EQ_2, currentQuantity: 2 });
    const res = await request(createApp())
      .post(`/api/inventory/equipment/${EQ_2}/checkout`)
      .set('Authorization', 'Bearer token')
      .send({ quantity: 5 });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Insufficient quantity/i);
    expect(state.currentQuantity).toBe(2);
    expect(state.checkouts).toHaveLength(0);
  });

  test('prevents concurrent checkout requests from exceeding available stock', async () => {
    const state = createAtomicEquipmentStore({ _id: EQ_3, currentQuantity: 4 });
    const app = createApp();

    const [resA, resB] = await Promise.all([
      request(app).post(`/api/inventory/equipment/${EQ_3}/checkout`).set('Authorization', 'Bearer token').send({ quantity: 3 }),
      request(app).post(`/api/inventory/equipment/${EQ_3}/checkout`).set('Authorization', 'Bearer token').send({ quantity: 3 }),
    ]);

    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([201, 400]);
    expect(state.currentQuantity).toBe(1);
    expect(state.checkouts).toHaveLength(1);
  });

  test('prevents concurrent full returns from double-crediting stock', async () => {
    const state = createAtomicEquipmentStore({
      _id: EQ_4,
      currentQuantity: 5,
      checkouts: [{ _id: CHK_1, userId: '507f1f77bcf86cd799439011', quantity: 3, status: 'checked_out' }],
    });
    const app = createApp();

    const [resA, resB] = await Promise.all([
      request(app).put(`/api/inventory/equipment/${EQ_4}/return`).set('Authorization', 'Bearer token').send({ checkoutId: CHK_1, quantity: 3 }),
      request(app).put(`/api/inventory/equipment/${EQ_4}/return`).set('Authorization', 'Bearer token').send({ checkoutId: CHK_1, quantity: 3 }),
    ]);

    const statuses = [resA.status, resB.status].sort();
    expect(statuses[0]).toBe(200);
    expect([400, 409]).toContain(statuses[1]);
    expect(state.currentQuantity).toBe(8);
    expect(state.checkouts[0].status).toBe('returned');
  });

  test('returns 409 conflict when two return requests read active checkout before atomic update', async () => {
    const state = createAtomicEquipmentStore({
      _id: EQ_4B,
      currentQuantity: 5,
      checkouts: [{ _id: CHK_1B, userId: '507f1f77bcf86cd799439011', quantity: 3, status: 'checked_out' }],
    });
    // Force both findById calls to see the active snapshot simultaneously
    const snapshot = {
      _id: EQ_4B,
      name: 'LiDAR Sensor',
      currentQuantity: 5,
      checkouts: [{ _id: CHK_1B, userId: '507f1f77bcf86cd799439011', quantity: 3, status: 'checked_out', toObject: () => ({ _id: CHK_1B, quantity: 3, status: 'checked_out' }) }],
    };
    Equipment.findById.mockResolvedValue(snapshot);

    const app = createApp();
    const res1 = await request(app).put(`/api/inventory/equipment/${EQ_4B}/return`).set('Authorization', 'Bearer token').send({ checkoutId: CHK_1B, quantity: 3 });
    const res2 = await request(app).put(`/api/inventory/equipment/${EQ_4B}/return`).set('Authorization', 'Bearer token').send({ checkoutId: CHK_1B, quantity: 3 });

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(409);
    expect(state.currentQuantity).toBe(8);
  });

  test('prevents concurrent partial returns from double-crediting or duplicating remaining checkouts', async () => {
    const state = createAtomicEquipmentStore({
      _id: EQ_5,
      currentQuantity: 5,
      checkouts: [{ _id: CHK_2, userId: '507f1f77bcf86cd799439011', quantity: 4, status: 'project_use', projectId: PROJ_1 }],
    });
    const app = createApp();

    const [resA, resB] = await Promise.all([
      request(app).put(`/api/inventory/equipment/${EQ_5}/return`).set('Authorization', 'Bearer token').send({ checkoutId: CHK_2, quantity: 1 }),
      request(app).put(`/api/inventory/equipment/${EQ_5}/return`).set('Authorization', 'Bearer token').send({ checkoutId: CHK_2, quantity: 1 }),
    ]);

    const statuses = [resA.status, resB.status].sort();
    expect(statuses[0]).toBe(200);
    expect([400, 409]).toContain(statuses[1]);
    expect(state.currentQuantity).toBe(6);
    expect(state.checkouts).toHaveLength(2);
    expect(state.checkouts[0].status).toBe('returned');
    expect(state.checkouts[1].status).toBe('project_use');
    expect(state.checkouts[1].quantity).toBe(3);
  });
});
