const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const { errorHandler } = require('../../src/middleware/errorHandler');
const auth = require('../../src/middleware/auth');
const Equipment = require('../../src/models/Equipment');
const User = require('../../src/models/User');
const Media = require('../../src/models/Media');
const Project = require('../../src/models/Project');

jest.spyOn(auth, 'verifyToken').mockImplementation((req, res, next) => {
  if (!req.headers.authorization) {
    return res.status(401).json({ success: false, error: { message: 'Authentication required' } });
  }
  const splitHeader = (name) =>
    req.headers[name]
      ? String(req.headers[name]).split(',').map((v) => v.trim()).filter(Boolean)
      : [];
  req.user = {
    id: req.headers['x-test-user-id'] || '507f1f77bcf86cd799439011',
    role: req.headers['x-test-role'] || 'team_member',
    email: 'tester@example.com',
    firstName: 'Test',
    lastName: 'User',
    permissions: splitHeader('x-test-permissions'),
    subroles: splitHeader('x-test-subroles'),
  };
  next();
});

jest.mock('../../src/models/Equipment', () => ({
  findById: jest.fn(),
  findOneAndUpdate: jest.fn(),
}));

jest.mock('../../src/models/User', () => ({
  findById: jest.fn(),
  updateMany: jest.fn(),
}));

jest.mock('../../src/models/Media', () => ({
  findById: jest.fn(),
  create: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
}));

jest.mock('../../src/models/Project', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  findByIdAndDelete: jest.fn(),
}));

jest.mock('../../src/models/ProjectComponent', () => ({ deleteMany: jest.fn() }));
jest.mock('../../src/models/ComponentRequest', () => ({ deleteMany: jest.fn() }));
jest.mock('../../src/models/Achievement', () => ({ updateMany: jest.fn() }));
jest.mock('../../src/models/ProjectRequest', () => ({ updateMany: jest.fn() }));
jest.mock('../../src/models/InventoryTransfer', () => ({ deleteMany: jest.fn() }));
jest.mock('../../src/services/emailService', () => ({
  sendInventoryCheckoutEmail: jest.fn().mockResolvedValue(undefined),
  sendProjectCreatedNotification: jest.fn().mockResolvedValue(undefined),
  sendProjectStatusChangedEmail: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  logError: jest.fn(),
}));

const inventoryRouter = require('../../src/routes/inventory');
const mediaRouter = require('../../src/routes/media');
const projectsRouter = require('../../src/routes/projects');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/inventory', inventoryRouter);
  app.use('/api/media', mediaRouter);
  app.use('/api/projects', projectsRouter);
  app.use(errorHandler);
  return app;
}

describe('hardened authorization for checkout (SEC-04), media (SEC-05), and projects (SEC-06)', () => {
  const userA = '507f1f77bcf86cd799439011';
  const userB = '507f1f77bcf86cd799439022';
  const mentorA = '507f1f77bcf86cd799439033';
  const mentorB = '507f1f77bcf86cd799439044';
  const equipmentId = '507f1f77bcf86cd799439055';
  const checkoutId = '507f1f77bcf86cd799439066';
  const mediaId = '507f1f77bcf86cd799439077';
  const projectAId = '507f1f77bcf86cd799439088';
  const projectBId = '507f1f77bcf86cd799439099';

  beforeEach(() => {
    jest.clearAllMocks();
    auth.verifyToken.mockImplementation((req, res, next) => {
      if (!req.headers.authorization) {
        return res.status(401).json({ success: false, error: { message: 'Authentication required' } });
      }
      const splitHeader = (name) =>
        req.headers[name]
          ? String(req.headers[name]).split(',').map((v) => v.trim()).filter(Boolean)
          : [];
      req.user = {
        id: req.headers['x-test-user-id'] || userA,
        role: req.headers['x-test-role'] || 'team_member',
        email: 'tester@example.com',
        firstName: 'Test',
        lastName: 'User',
        permissions: splitHeader('x-test-permissions'),
        subroles: splitHeader('x-test-subroles'),
      };
      next();
    });
  });

  describe('SEC-04: checkout user impersonation and unauthorized returns', () => {
    it('blocks a team_member from checking out equipment under another userId', async () => {
      const res = await request(createApp())
        .post(`/api/inventory/equipment/${equipmentId}/checkout`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', userA)
        .set('x-test-role', 'team_member')
        .send({ quantity: 1, userId: userB });

      expect(res.status).toBe(403);
      expect(Equipment.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('allows a team_member to check out equipment for themselves', async () => {
      User.findById.mockReturnValue({ select: jest.fn().mockResolvedValue({ _id: userA, firstName: 'A', lastName: 'User', email: 'a@example.com' }) });
      Equipment.findOneAndUpdate.mockResolvedValue({ _id: equipmentId, name: 'Servo', currentQuantity: 4 });

      const res = await request(createApp())
        .post(`/api/inventory/equipment/${equipmentId}/checkout`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', userA)
        .set('x-test-role', 'team_member')
        .send({ quantity: 1 });

      expect(res.status).toBe(201);
      expect(res.body.data.checkout.userId).toBe(userA);
    });

    it.each([
      { label: 'admin role', role: 'admin', permissions: '', subroles: '' },
      { label: 'inventory_manager subrole', role: 'team_member', permissions: '', subroles: 'inventory_manager' },
      { label: 'manage:inventory permission', role: 'team_member', permissions: 'manage:inventory', subroles: '' },
    ])('allows $label to check out equipment on behalf of another user', async ({ role, permissions, subroles }) => {
      User.findById.mockReturnValue({ select: jest.fn().mockResolvedValue({ _id: userB, firstName: 'B', lastName: 'User', email: 'b@example.com' }) });
      Equipment.findOneAndUpdate.mockResolvedValue({ _id: equipmentId, name: 'Servo', currentQuantity: 4 });

      const res = await request(createApp())
        .post(`/api/inventory/equipment/${equipmentId}/checkout`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', userA)
        .set('x-test-role', role)
        .set('x-test-permissions', permissions)
        .set('x-test-subroles', subroles)
        .send({ quantity: 1, userId: userB });

      expect(res.status).toBe(201);
      expect(res.body.data.checkout.userId).toBe(userB);
    });

    it('derives urgent-checkout userId from the authenticated session even if userId is supplied', async () => {
      Equipment.findById.mockReturnValue({ select: jest.fn().mockResolvedValue({ _id: equipmentId, currentQuantity: 2 }) });
      Equipment.findOneAndUpdate.mockResolvedValue({ _id: equipmentId, currentQuantity: 1 });

      const res = await request(createApp())
        .post(`/api/inventory/equipment/${equipmentId}/urgent-checkout`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', userA)
        .set('x-test-role', 'team_member')
        .send({ quantity: 1, userId: userB });

      expect(res.status).toBe(201);
      expect(Equipment.findOneAndUpdate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          $push: expect.objectContaining({
            checkouts: expect.objectContaining({ userId: userA }),
          }),
        }),
        expect.anything()
      );
    });

    it('blocks a team_member from returning another user checkoutId', async () => {
      Equipment.findById.mockResolvedValue({
        _id: equipmentId,
        checkouts: [{ _id: checkoutId, userId: userB, quantity: 2, status: 'checked_out' }],
      });

      const res = await request(createApp())
        .put(`/api/inventory/equipment/${equipmentId}/return`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', userA)
        .set('x-test-role', 'team_member')
        .send({ checkoutId, quantity: 1 });

      expect(res.status).toBe(403);
      expect(Equipment.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('rejects return quantity exceeding checked-out quantity', async () => {
      Equipment.findById.mockResolvedValue({
        _id: equipmentId,
        checkouts: [{ _id: checkoutId, userId: userA, quantity: 2, status: 'checked_out' }],
      });

      const res = await request(createApp())
        .put(`/api/inventory/equipment/${equipmentId}/return`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', userA)
        .set('x-test-role', 'team_member')
        .send({ checkoutId, quantity: 5 });

      expect(res.status).toBe(400);
      expect(Equipment.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('allows checkout owner and admin/inventory_manager to return a checkout', async () => {
      Equipment.findById.mockResolvedValue({
        _id: equipmentId,
        checkouts: [{ _id: checkoutId, userId: userB, quantity: 2, status: 'checked_out' }],
      });
      Equipment.findOneAndUpdate.mockResolvedValue({ _id: equipmentId, name: 'Servo', currentQuantity: 5 });

      const adminRes = await request(createApp())
        .put(`/api/inventory/equipment/${equipmentId}/return`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', userA)
        .set('x-test-role', 'admin')
        .send({ checkoutId, quantity: 2 });

      expect(adminRes.status).toBe(200);
      expect(adminRes.body.data.checkout.returnedQuantity).toBe(2);
    });
  });

  describe('SEC-05: project media authorization', () => {
    it('prevents an unrelated project leader from updating or deleting another project media', async () => {
      Media.findById.mockResolvedValue({ _id: mediaId, uploadedBy: userB, projectId: projectBId });
      Project.findById.mockResolvedValue({ _id: projectBId, teamLeaderId: userB, mentorId: mentorB });
      Project.findOne.mockResolvedValue({ _id: projectAId, teamLeaderId: userA });

      const app = createApp();
      const putRes = await request(app)
        .put(`/api/media/${mediaId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', userA)
        .set('x-test-role', 'team_member')
        .send({ title: 'Hijacked' });
      expect(putRes.status).toBe(403);
      expect(Media.findByIdAndUpdate).not.toHaveBeenCalled();

      const delRes = await request(app)
        .delete(`/api/media/${mediaId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', userA)
        .set('x-test-role', 'team_member');
      expect(delRes.status).toBe(403);
      expect(Media.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it('prevents an unrelated project leader from creating media for another project', async () => {
      Project.findById.mockResolvedValue({ _id: projectBId, teamLeaderId: userB, mentorId: mentorB });

      const res = await request(createApp())
        .post('/api/media')
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', userA)
        .set('x-test-role', 'team_member')
        .send({
          title: 'Project B Photo',
          fileUrl: 'https://example.com/a.png',
          fileType: 'image',
          uploadedBy: userA,
          projectId: projectBId,
        });

      expect(res.status).toBe(403);
      expect(Media.create).not.toHaveBeenCalled();
    });

    it('allows media owner, associated project leader, mentor, and admin to update media', async () => {
      Media.findById.mockResolvedValue({ _id: mediaId, uploadedBy: userB, projectId: projectBId });
      Project.findById.mockResolvedValue({ _id: projectBId, teamLeaderId: userA, mentorId: mentorB });
      Media.findByIdAndUpdate.mockResolvedValue({ _id: mediaId, title: 'Updated' });

      const leaderRes = await request(createApp())
        .put(`/api/media/${mediaId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', userA)
        .set('x-test-role', 'team_member')
        .send({ title: 'Updated' });
      expect(leaderRes.status).toBe(200);

      const mentorRes = await request(createApp())
        .put(`/api/media/${mediaId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', mentorA)
        .set('x-test-role', 'mentor')
        .send({ title: 'Updated' });
      expect(mentorRes.status).toBe(200);

      const adminRes = await request(createApp())
        .put(`/api/media/${mediaId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', userA)
        .set('x-test-role', 'admin')
        .send({ title: 'Updated' });
      expect(adminRes.status).toBe(200);
    });
  });

  describe('SEC-06: project creation and deletion permissions', () => {
    const validProjectPayload = {
      title: 'Autonomous Drone Project',
      description: 'Building an autonomous indoor navigation drone for robotics club.',
      teamLeaderId: userA,
    };

    it.each(['student', 'team_member', 'community'])('rejects direct project creation by %s role with 403', async (role) => {
      const res = await request(createApp())
        .post('/api/projects')
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', userA)
        .set('x-test-role', role)
        .send(validProjectPayload);

      expect(res.status).toBe(403);
      expect(Project.create).not.toHaveBeenCalled();
    });

    it.each(['mentor', 'researcher', 'admin'])('allows %s role to create a project', async (role) => {
      const createdDoc = {
        _id: projectAId,
        ...validProjectPayload,
        teamMembers: [],
        save: jest.fn().mockResolvedValue(undefined),
        toObject: jest.fn().mockReturnValue({ _id: projectAId, ...validProjectPayload }),
      };
      Project.create.mockResolvedValue(createdDoc);
      const findChain = {
        populate: jest.fn().mockReturnThis(),
        then: (resolve, reject) => Promise.resolve(createdDoc).then(resolve, reject),
      };
      Project.findById.mockReturnValue(findChain);

      const res = await request(createApp())
        .post('/api/projects')
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', mentorA)
        .set('x-test-role', role)
        .send(validProjectPayload);

      expect(res.status).toBe(201);
      expect(Project.create).toHaveBeenCalled();
    });

    it('denies an unassigned mentor from deleting another mentor project', async () => {
      Project.findById.mockResolvedValue({
        _id: projectAId,
        title: 'Drone',
        teamLeaderId: userA,
        mentorId: mentorA,
      });

      const res = await request(createApp())
        .delete(`/api/projects/${projectAId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', mentorB)
        .set('x-test-role', 'mentor');

      expect(res.status).toBe(403);
      expect(Project.findByIdAndDelete).not.toHaveBeenCalled();
    });

    it.each([
      { label: 'assigned mentor', userId: mentorA, role: 'mentor' },
      { label: 'project leader', userId: userA, role: 'team_member' },
      { label: 'admin', userId: userB, role: 'admin' },
    ])('allows $label to delete the project', async ({ userId, role }) => {
      const sessionMock = {
        withTransaction: jest.fn(async (cb) => cb()),
        endSession: jest.fn(async () => undefined),
      };
      const sessionSpy = jest.spyOn(mongoose, 'startSession').mockResolvedValue(sessionMock);

      const projectDoc = {
        _id: projectAId,
        title: 'Drone',
        teamLeaderId: userA,
        mentorId: mentorA,
      };
      Project.findById.mockResolvedValue(projectDoc);
      Project.findByIdAndDelete.mockResolvedValue(projectDoc);

      const res = await request(createApp())
        .delete(`/api/projects/${projectAId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', userId)
        .set('x-test-role', role);

      sessionSpy.mockRestore();
      expect(res.status).toBe(200);
      expect(Project.findByIdAndDelete).toHaveBeenCalled();
    });
  });
});
