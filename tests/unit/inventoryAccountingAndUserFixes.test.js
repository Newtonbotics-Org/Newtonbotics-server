const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const { errorHandler } = require('../../src/middleware/errorHandler');
const auth = require('../../src/middleware/auth');
const Equipment = require('../../src/models/Equipment');
const EquipmentCategory = require('../../src/models/EquipmentCategory');
const User = require('../../src/models/User');
const Subrole = require('../../src/models/Subrole');
const { sendRoleAssignedEmail } = require('../../src/services/emailService');
const logger = require('../../src/utils/logger');
const { computeEquipmentStatus } = require('../../src/utils/equipmentStatus');

const objectIdA = new mongoose.Types.ObjectId('507f1f77bcf86cd799439011');
const objectIdB = new mongoose.Types.ObjectId('507f1f77bcf86cd799439022');

jest.spyOn(auth, 'verifyToken').mockImplementation((req, res, next) => {
  if (!req.headers.authorization) {
    return res.status(401).json({ success: false });
  }
  const idHeader = req.headers['x-test-user-id'];
  req.user = {
    id: idHeader === 'null' ? null : idHeader === 'obj-a' ? objectIdA : idHeader || String(objectIdA),
    role: req.headers['x-test-role'] || 'team_member',
    email: 'tester@example.com',
    firstName: 'Test',
    lastName: 'User',
    permissions: [],
    subroles: [],
  };
  next();
});

jest.mock('../../src/models/Equipment', () => ({
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndUpdate: jest.fn(),
  create: jest.fn(),
  updateOne: jest.fn().mockResolvedValue({ modifiedCount: 1 }),
}));
jest.mock('../../src/models/EquipmentCategory', () => ({ exists: jest.fn() }));
jest.mock('../../src/models/User', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
}));
jest.mock('../../src/models/Subrole', () => ({ findOne: jest.fn() }));
jest.mock('../../src/models/PastLeader', () => ({}));
const emptyChain = () => ({
  select: jest.fn().mockReturnThis(),
  populate: jest.fn().mockReturnThis(),
  sort: jest.fn().mockReturnThis(),
  limit: jest.fn().mockReturnThis(),
  lean: jest.fn().mockResolvedValue([]),
  then: (resolve, reject) => Promise.resolve([]).then(resolve, reject),
});
jest.mock('../../src/models/Project', () => ({ find: jest.fn(() => emptyChain()) }));
jest.mock('../../src/models/Event', () => ({ find: jest.fn(() => emptyChain()) }));
jest.mock('../../src/models/Workshop', () => ({ find: jest.fn(() => emptyChain()) }));
jest.mock('../../src/models/InternalMessage', () => ({ find: jest.fn(() => emptyChain()), countDocuments: jest.fn().mockResolvedValue(0) }));
jest.mock('../../src/models/NewsApplication', () => ({ find: jest.fn(() => emptyChain()) }));
jest.mock('../../src/models/ProjectRequest', () => ({ find: jest.fn(() => emptyChain()) }));
jest.mock('../../src/services/emailService', () => ({
  sendInventoryCheckoutEmail: jest.fn().mockResolvedValue(undefined),
  sendRoleAssignedEmail: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../src/services/academicYearService', () => ({
  getAcademicYearStatus: jest.fn().mockReturnValue({ yearOfStudy: 2 }),
  isValidAcademicYearSelection: jest.fn().mockReturnValue(true),
}));
jest.mock('../../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  logError: jest.fn(),
}));

const inventoryRouter = require('../../src/routes/inventory');
const usersRouter = require('../../src/routes/users');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/inventory', inventoryRouter);
  app.use('/api/users', usersRouter);
  app.use(errorHandler);
  return app;
}

describe('BUG-01, BUG-02, BUG-03, BUG-04 fixes', () => {
  const equipId = '507f1f77bcf86cd799439055';
  const chkId = '507f1f77bcf86cd799439066';
  const catId = '507f1f77bcf86cd799439077';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('BUG-01: Urgent checkout and return phantom stock prevention', () => {
    it('credits 0 stock when returning a fully overdrawn urgent checkout (fulfilledQuantity = 0)', async () => {
      Equipment.findById.mockResolvedValue({
        _id: equipId,
        currentQuantity: 0,
        minQuantity: 1,
        status: 'out_of_stock',
        checkouts: [
          {
            _id: chkId,
            userId: String(objectIdA),
            quantity: 5,
            isUrgent: true,
            requestedQuantity: 5,
            fulfilledQuantity: 0,
            overdrawnQuantity: 5,
            status: 'checked_out',
          },
        ],
      });
      Equipment.findOneAndUpdate.mockResolvedValue({
        _id: equipId,
        name: 'Motor',
        currentQuantity: 0,
        minQuantity: 1,
        status: 'out_of_stock',
      });

      const res = await request(createApp())
        .put(`/api/inventory/equipment/${equipId}/return`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'admin')
        .set('x-test-user-id', String(objectIdA))
        .send({ checkoutId: chkId });

      expect(res.status).toBe(200);
      expect(Equipment.findOneAndUpdate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ $inc: { currentQuantity: 0 } }),
        expect.anything()
      );
      expect(res.body.data.equipment.currentQuantity).toBe(0);
    });

    it('caps partial return stock credit to fulfilledQuantity and updates remaining fulfilled/overdrawn', async () => {
      const sessionMock = {
        withTransaction: jest.fn(async (cb) => cb()),
        endSession: jest.fn().mockResolvedValue(undefined),
      };
      const sessionSpy = jest.spyOn(mongoose, 'startSession').mockResolvedValue(sessionMock);

      Equipment.findById.mockResolvedValue({
        _id: equipId,
        currentQuantity: 0,
        minQuantity: 1,
        status: 'out_of_stock',
        checkouts: [
          {
            _id: chkId,
            userId: String(objectIdA),
            quantity: 5,
            isUrgent: true,
            requestedQuantity: 5,
            fulfilledQuantity: 2,
            overdrawnQuantity: 3,
            status: 'checked_out',
            toObject() {
              return { ...this };
            },
          },
        ],
      });
      Equipment.findOneAndUpdate
        .mockResolvedValueOnce({ _id: equipId, currentQuantity: 2 })
        .mockResolvedValueOnce({ _id: equipId, name: 'Motor', currentQuantity: 2, minQuantity: 1, status: 'out_of_stock' });

      const res = await request(createApp())
        .put(`/api/inventory/equipment/${equipId}/return`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'admin')
        .set('x-test-user-id', String(objectIdA))
        .send({ checkoutId: chkId, quantity: 3 });

      sessionSpy.mockRestore();
      expect(res.status).toBe(200);
      expect(Equipment.findOneAndUpdate.mock.calls[0][1].$inc).toEqual({
        currentQuantity: 2,
        'checkouts.$.quantity': -3,
      });
      expect(Equipment.findOneAndUpdate.mock.calls[1][1].$push.checkouts).toEqual(
        expect.objectContaining({
          quantity: 2,
          fulfilledQuantity: 0,
          overdrawnQuantity: 2,
        })
      );
    });

    it('rejects duplicate return of an already returned checkout with 400', async () => {
      Equipment.findById.mockResolvedValue({
        _id: equipId,
        checkouts: [{ _id: chkId, userId: String(objectIdA), quantity: 2, status: 'returned' }],
      });

      const res = await request(createApp())
        .put(`/api/inventory/equipment/${equipId}/return`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'admin')
        .set('x-test-user-id', String(objectIdA))
        .send({ checkoutId: chkId });

      expect(res.status).toBe(400);
      expect(Equipment.findOneAndUpdate).not.toHaveBeenCalled();
    });
  });

  describe('BUG-02: Equipment status and quantity synchronization', () => {
    it('computes available, low_stock, and out_of_stock while preserving maintenance and retired', () => {
      expect(computeEquipmentStatus(10, 2, 'available')).toBe('available');
      expect(computeEquipmentStatus(2, 2, 'available')).toBe('low_stock');
      expect(computeEquipmentStatus(0, 2, 'available')).toBe('out_of_stock');
      expect(computeEquipmentStatus(0, 2, 'maintenance')).toBe('maintenance');
      expect(computeEquipmentStatus(10, 2, 'retired')).toBe('retired');
    });

    it('synchronizes status on equipment creation and update', async () => {
      EquipmentCategory.exists.mockResolvedValue(true);
      Equipment.create.mockImplementation(async (doc) => ({ _id: equipId, ...doc }));

      const createRes = await request(createApp())
        .post('/api/inventory/equipment')
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'admin')
        .send({ name: 'LiPo Battery', categoryId: catId, currentQuantity: 0, minQuantity: 2 });

      expect(createRes.status).toBe(201);
      expect(Equipment.create).toHaveBeenCalledWith(expect.objectContaining({ status: 'out_of_stock' }));

      Equipment.findById.mockReturnValue({
        select: jest.fn().mockResolvedValue({ _id: equipId, currentQuantity: 5, minQuantity: 2, status: 'available' }),
      });
      Equipment.findByIdAndUpdate.mockResolvedValue({ _id: equipId, currentQuantity: 2, minQuantity: 2, status: 'low_stock' });

      const updateRes = await request(createApp())
        .put(`/api/inventory/equipment/${equipId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'admin')
        .send({ currentQuantity: 2 });

      expect(updateRes.status).toBe(200);
      expect(Equipment.findByIdAndUpdate).toHaveBeenCalledWith(
        equipId,
        expect.objectContaining({ currentQuantity: 2, status: 'low_stock' }),
        expect.anything()
      );
    });
  });

  describe('BUG-03: ObjectId vs string user identity comparison', () => {
    it('allows non-admin user to read own profile and dashboard when req.user.id is an ObjectId', async () => {
      const userDoc = {
        _id: objectIdA,
        email: 'a@example.com',
        firstName: 'A',
        lastName: 'User',
        role: 'student',
        isActive: true,
        permissions: [],
      };
      User.findById.mockReturnValue({
        select: jest.fn().mockResolvedValue(userDoc),
      });

      const app = createApp();
      const profileRes = await request(app)
        .get(`/api/users/${String(objectIdA)}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', 'obj-a')
        .set('x-test-role', 'student');
      expect(profileRes.status).toBe(200);

      const dashRes = await request(app)
        .get(`/api/users/${String(objectIdA)}/dashboard`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', 'obj-a')
        .set('x-test-role', 'student');
      expect(dashRes.status).toBe(200);
    });

    it('denies cross-user and null-identity access with 403', async () => {
      const app = createApp();
      const crossRes = await request(app)
        .get(`/api/users/${String(objectIdB)}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', 'obj-a')
        .set('x-test-role', 'student');
      expect(crossRes.status).toBe(403);

      const nullRes = await request(app)
        .get(`/api/users/${String(objectIdA)}/dashboard`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', 'null')
        .set('x-test-role', 'student');
      expect(nullRes.status).toBe(403);
    });
  });

  describe('BUG-04: Role assignment email and subrole audit log', () => {
    it('sends role assigned email when role changes and skips when unchanged', async () => {
      const userDoc = {
        _id: objectIdB,
        email: 'member@example.com',
        firstName: 'Test',
        lastName: 'Member',
        role: 'student',
        subroles: [],
        save: jest.fn().mockResolvedValue(undefined),
      };
      User.findById.mockResolvedValue(userDoc);

      const app = createApp();
      const resChanged = await request(app)
        .put(`/api/users/${String(objectIdB)}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'admin')
        .send({ role: 'team_member' });

      expect(resChanged.status).toBe(200);
      expect(sendRoleAssignedEmail).toHaveBeenCalledTimes(1);
      expect(sendRoleAssignedEmail).toHaveBeenCalledWith(expect.objectContaining({ role: 'team_member' }));

      jest.clearAllMocks();
      User.findById.mockResolvedValue(userDoc);

      const resUnchanged = await request(app)
        .put(`/api/users/${String(objectIdB)}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'admin')
        .send({ role: 'team_member' });

      expect(resUnchanged.status).toBe(200);
      expect(sendRoleAssignedEmail).not.toHaveBeenCalled();
    });

    it('logs previousSubroles before mutation and omits sensitive PII in subrole audit log', async () => {
      Subrole.findOne.mockResolvedValue({ name: 'event_manager', isActive: true });
      const userDoc = {
        _id: objectIdB,
        email: 'sensitive@example.com',
        firstName: 'Test',
        lastName: 'Member',
        role: 'team_member',
        subroles: ['project_manager'],
        save: jest.fn().mockResolvedValue(undefined),
      };
      User.findById.mockResolvedValue(userDoc);

      const res = await request(createApp())
        .put(`/api/users/${String(objectIdB)}/subroles`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', String(objectIdA))
        .set('x-test-role', 'admin')
        .send({ subroles: ['event_manager'] });

      expect(res.status).toBe(200);
      expect(logger.info).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          actorId: String(objectIdA),
          targetUserId: String(objectIdB),
          previousSubroles: ['project_manager'],
          newSubroles: ['event_manager'],
        })
      );
      expect(logger.info.mock.calls[0][1]).not.toHaveProperty('targetUserEmail');
    });
  });
});
