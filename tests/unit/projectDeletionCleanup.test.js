const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const { errorHandler } = require('../../src/middleware/errorHandler');

jest.mock('../../src/middleware/auth', () => ({
  optionalAuth: (_req, _res, next) => next(),
  verifyToken: (req, res, next) => {
    if (!req.headers.authorization) {
      return res.status(401).json({ success: false, message: 'Access token required' });
    }
    req.user = {
      id: req.headers['x-test-user-id'] || '507f1f77bcf86cd799439011',
      role: req.headers['x-test-role'] || 'student',
      email: 'user@example.com',
    };
    next();
  },
  requireTeamMember: (_req, _res, next) => next(),
  requireMentor: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
  requireAdminPageAccess: () => (_req, _res, next) => next(),
  requireProjectTeamMember: (_req, _res, next) => next(),
  requireProjectLeaderAccess: (_req, _res, next) => next(),
}));

jest.mock('../../src/models/Project', () => ({
  findById: jest.fn(),
  findByIdAndDelete: jest.fn(),
}));
jest.mock('../../src/models/User', () => ({
  updateMany: jest.fn(),
}));
jest.mock('../../src/models/ProjectComponent', () => ({
  deleteMany: jest.fn(),
}));
jest.mock('../../src/models/ComponentRequest', () => ({
  deleteMany: jest.fn(),
}));
jest.mock('../../src/models/Achievement', () => ({
  updateMany: jest.fn(),
}));
jest.mock('../../src/models/ProjectRequest', () => ({
  updateMany: jest.fn(),
}));
jest.mock('../../src/models/Equipment', () => ({
  deleteMany: jest.fn(),
  updateMany: jest.fn(),
}));
jest.mock('../../src/models/InventoryTransfer', () => ({
  deleteMany: jest.fn(),
}));
jest.mock('../../src/services/emailService', () => ({
  sendProjectCreatedNotification: jest.fn(),
  sendProjectStatusChangedEmail: jest.fn(),
}));
jest.mock('../../src/utils/logger', () => ({
  logError: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const Project = require('../../src/models/Project');
const User = require('../../src/models/User');
const ProjectComponent = require('../../src/models/ProjectComponent');
const ComponentRequest = require('../../src/models/ComponentRequest');
const Achievement = require('../../src/models/Achievement');
const ProjectRequest = require('../../src/models/ProjectRequest');
const Equipment = require('../../src/models/Equipment');
const InventoryTransfer = require('../../src/models/InventoryTransfer');
const projectsRouter = require('../../src/routes/projects');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/projects', projectsRouter);
  app.use(errorHandler);
  return app;
}

describe('Project deletion transactional cleanup & orphan prevention', () => {
  const projectId = '507f1f77bcf86cd799439051';
  const leaderId = '507f1f77bcf86cd799439011';
  const otherUserId = '507f1f77bcf86cd799439099';
  let sessionMock;

  beforeEach(() => {
    jest.clearAllMocks();
    sessionMock = {
      withTransaction: jest.fn(async (cb) => cb()),
      endSession: jest.fn(async () => undefined),
    };
    jest.spyOn(mongoose, 'startSession').mockResolvedValue(sessionMock);

    Project.findById.mockResolvedValue({
      _id: projectId,
      title: 'Autonomous Rover',
      teamLeaderId: leaderId,
      teamMembers: [],
    });
    Project.findByIdAndDelete.mockResolvedValue({
      _id: projectId,
      title: 'Autonomous Rover',
    });
    ProjectComponent.deleteMany.mockResolvedValue({ deletedCount: 2 });
    ComponentRequest.deleteMany.mockResolvedValue({ deletedCount: 1 });
    User.updateMany.mockResolvedValue({ modifiedCount: 2 });
    Achievement.updateMany.mockResolvedValue({ modifiedCount: 1 });
    ProjectRequest.updateMany.mockResolvedValue({ modifiedCount: 1 });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('rejects unauthenticated and unauthorized users without deleting or modifying records', async () => {
    const app = createApp();

    const unauth = await request(app).delete(`/api/projects/${projectId}`);
    expect(unauth.status).toBe(401);

    const forbidden = await request(app)
      .delete(`/api/projects/${projectId}`)
      .set('Authorization', 'Bearer token')
      .set('x-test-user-id', otherUserId)
      .set('x-test-role', 'team_member');

    expect(forbidden.status).toBe(403);
    expect(Project.findByIdAndDelete).not.toHaveBeenCalled();
    expect(ProjectComponent.deleteMany).not.toHaveBeenCalled();
    expect(ComponentRequest.deleteMany).not.toHaveBeenCalled();
  });

  test('deletes project-owned records and unlinks optional references inside a transaction while preserving shared inventory', async () => {
    const res = await request(createApp())
      .delete(`/api/projects/${projectId}`)
      .set('Authorization', 'Bearer admin-token')
      .set('x-test-role', 'admin');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(mongoose.startSession).toHaveBeenCalledTimes(1);
    expect(sessionMock.withTransaction).toHaveBeenCalledTimes(1);
    expect(sessionMock.endSession).toHaveBeenCalledTimes(1);

    const expectedObjId = new mongoose.Types.ObjectId(projectId);
    expect(Project.findByIdAndDelete).toHaveBeenCalledWith(expectedObjId, { session: sessionMock });
    expect(ProjectComponent.deleteMany).toHaveBeenCalledWith({ projectId: expectedObjId }, { session: sessionMock });
    expect(ComponentRequest.deleteMany).toHaveBeenCalledWith({ projectId: expectedObjId }, { session: sessionMock });
    expect(User.updateMany).toHaveBeenCalledWith(
      { 'currentProjects.projectId': expectedObjId },
      { $pull: { currentProjects: { projectId: expectedObjId } } },
      { session: sessionMock }
    );
    expect(Achievement.updateMany).toHaveBeenCalledWith(
      { projectId: expectedObjId },
      { $unset: { projectId: '' } },
      { session: sessionMock }
    );
    expect(ProjectRequest.updateMany).toHaveBeenCalledWith(
      { projectId: expectedObjId },
      { $unset: { projectId: '' } },
      { session: sessionMock }
    );

    // Shared lab inventory and audit transfer history must NOT be deleted
    expect(Equipment.deleteMany).not.toHaveBeenCalled();
    expect(Equipment.updateMany).not.toHaveBeenCalled();
    expect(InventoryTransfer.deleteMany).not.toHaveBeenCalled();
  });

  test('DELETE /:id/self also performs transactional cleanup when team leader has no active members', async () => {
    const res = await request(createApp())
      .delete(`/api/projects/${projectId}/self`)
      .set('Authorization', 'Bearer leader-token')
      .set('x-test-user-id', leaderId)
      .set('x-test-role', 'team_member');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(sessionMock.withTransaction).toHaveBeenCalledTimes(1);
    expect(ProjectComponent.deleteMany).toHaveBeenCalledTimes(1);
    expect(ComponentRequest.deleteMany).toHaveBeenCalledTimes(1);
    expect(sessionMock.endSession).toHaveBeenCalledTimes(1);
  });

  test('rolls back transaction and closes session if cleanup fails mid-transaction', async () => {
    let rolledBack = false;
    sessionMock.withTransaction.mockImplementation(async (cb) => {
      try {
        await cb();
      } catch (err) {
        rolledBack = true;
        throw err;
      }
    });
    ComponentRequest.deleteMany.mockRejectedValue(new Error('DB write failure'));

    const res = await request(createApp())
      .delete(`/api/projects/${projectId}`)
      .set('Authorization', 'Bearer admin-token')
      .set('x-test-role', 'admin');

    expect(res.status).toBe(500);
    expect(rolledBack).toBe(true);
    expect(sessionMock.endSession).toHaveBeenCalledTimes(1);
  });
});
