const express = require('express');
const request = require('supertest');
const { errorHandler } = require('../../src/middleware/errorHandler');
const Project = require('../../src/models/Project');
const ProjectComponent = require('../../src/models/ProjectComponent');
const auth = require('../../src/middleware/auth');

// Mock only verifyToken so real requireStudent, requireTeamMember, requireProjectTeamMember run
jest.spyOn(auth, 'verifyToken').mockImplementation((req, res, next) => {
  if (!req.headers.authorization) {
    return res.status(401).json({ success: false, error: { message: 'Authentication required' } });
  }
  const permissions = req.headers['x-test-permissions']
    ? String(req.headers['x-test-permissions']).split(',').map((p) => p.trim()).filter(Boolean)
    : [];
  req.user = {
    id: req.headers['x-test-user-id'] || '507f1f77bcf86cd799439012',
    role: req.headers['x-test-role'] || 'student',
    permissions,
  };
  next();
});

jest.mock('../../src/models/Project', () => ({
  findById: jest.fn(),
}));

jest.mock('../../src/models/ProjectComponent', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  countDocuments: jest.fn(),
}));

const projectComponentsRouter = require('../../src/routes/projectComponents');
const projectInventoryRouter = require('../../src/routes/projectInventory');
const inventoryRouter = require('../../src/routes/inventory');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/projects', projectComponentsRouter);
  app.use('/api/inventory', projectInventoryRouter);
  app.use('/api/inventory', inventoryRouter);
  app.use(errorHandler);
  return app;
}

function mockFindChain(result) {
  return {
    sort: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
  };
}

describe('project components (SEC-02) and team member boundary (SEC-03)', () => {
  const projectId = '507f1f77bcf86cd799439011';
  const componentId = '507f1f77bcf86cd799439022';
  const leaderId = '507f1f77bcf86cd799439031';
  const mentorId = '507f1f77bcf86cd799439032';
  const memberId = '507f1f77bcf86cd799439033';
  const outsiderId = '507f1f77bcf86cd799439099';

  const privateProject = {
    _id: projectId,
    isPublic: false,
    teamLeaderId: leaderId,
    mentorId,
    teamMembers: [{ userId: memberId, role: 'builder' }],
  };

  const sampleComponent = {
    _id: componentId,
    projectId,
    name: 'LiDAR Sensor',
    category: 'Sensors',
    quantity: 1,
    isDeleted: false,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    auth.verifyToken.mockImplementation((req, res, next) => {
      if (!req.headers.authorization) {
        return res.status(401).json({ success: false, error: { message: 'Authentication required' } });
      }
      const permissions = req.headers['x-test-permissions']
        ? String(req.headers['x-test-permissions']).split(',').map((p) => p.trim()).filter(Boolean)
        : [];
      req.user = {
        id: req.headers['x-test-user-id'] || outsiderId,
        role: req.headers['x-test-role'] || 'student',
        permissions,
      };
      next();
    });
    Project.findById.mockResolvedValue(privateProject);
    ProjectComponent.find.mockReturnValue(mockFindChain([sampleComponent]));
    ProjectComponent.countDocuments.mockResolvedValue(1);
    ProjectComponent.findOne.mockResolvedValue(sampleComponent);
  });

  describe('SEC-03: requireTeamMember role boundary', () => {
    it.each(['student', 'community'])('rejects %s role in requireTeamMember', (role) => {
      const next = jest.fn();
      auth.requireTeamMember({ user: { id: outsiderId, role } }, {}, next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    });

    it.each(['team_member', 'mentor', 'researcher', 'admin'])('allows %s role in requireTeamMember', (role) => {
      const next = jest.fn();
      auth.requireTeamMember({ user: { id: outsiderId, role } }, {}, next);
      expect(next).toHaveBeenCalledWith();
    });

    it('blocks student and community users from team-member inventory checkout route', async () => {
      const app = createApp();

      const studentRes = await request(app)
        .post(`/api/inventory/equipment/${componentId}/checkout`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'student')
        .send({ quantity: 1 });
      expect(studentRes.status).toBe(403);

      const communityRes = await request(app)
        .post(`/api/inventory/equipment/${componentId}/checkout`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'community')
        .send({ quantity: 1 });
      expect(communityRes.status).toBe(403);
    });
  });

  describe('SEC-02: project component read authorization (legacy & canonical)', () => {
    it.each([
      `/api/projects/${projectId}/components`,
      `/api/projects/${projectId}/components/${componentId}`,
      `/api/inventory/projects/${projectId}/components`,
    ])('rejects unauthenticated request to %s with 401', async (url) => {
      const res = await request(createApp()).get(url);
      expect(res.status).toBe(401);
    });

    it.each([
      `/api/projects/${projectId}/components`,
      `/api/projects/${projectId}/components/${componentId}`,
      `/api/inventory/projects/${projectId}/components`,
    ])('denies community user on %s with 403', async (url) => {
      const res = await request(createApp())
        .get(url)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', memberId)
        .set('x-test-role', 'community');
      expect(res.status).toBe(403);
    });

    it.each([
      `/api/projects/${projectId}/components`,
      `/api/projects/${projectId}/components/${componentId}`,
      `/api/inventory/projects/${projectId}/components`,
    ])('denies unrelated user accessing private project components at %s with 403', async (url) => {
      const res = await request(createApp())
        .get(url)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', outsiderId)
        .set('x-test-role', 'team_member');
      expect(res.status).toBe(403);
    });

    it('denies an unrelated mentor not assigned to the project', async () => {
      const res = await request(createApp())
        .get(`/api/projects/${projectId}/components`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', outsiderId)
        .set('x-test-role', 'mentor');
      expect(res.status).toBe(403);
    });

    it.each([
      { label: 'project member (student)', userId: memberId, role: 'student', permissions: '' },
      { label: 'project leader', userId: leaderId, role: 'team_member', permissions: '' },
      { label: 'assigned project mentor', userId: mentorId, role: 'mentor', permissions: '' },
      { label: 'admin', userId: outsiderId, role: 'admin', permissions: '' },
      { label: 'system:admin permission', userId: outsiderId, role: 'team_member', permissions: 'system:admin' },
    ])('allows $label to read both legacy and canonical project component endpoints', async ({ userId, role, permissions }) => {
      const app = createApp();

      const legacyList = await request(app)
        .get(`/api/projects/${projectId}/components`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', userId)
        .set('x-test-role', role)
        .set('x-test-permissions', permissions);
      expect(legacyList.status).toBe(200);
      expect(legacyList.body.data.items).toHaveLength(1);

      const legacyDetail = await request(app)
        .get(`/api/projects/${projectId}/components/${componentId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', userId)
        .set('x-test-role', role)
        .set('x-test-permissions', permissions);
      expect(legacyDetail.status).toBe(200);
      expect(legacyDetail.body.data.item._id).toBe(componentId);

      const canonicalList = await request(app)
        .get(`/api/inventory/projects/${projectId}/components`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', userId)
        .set('x-test-role', role)
        .set('x-test-permissions', permissions);
      expect(canonicalList.status).toBe(200);
      expect(canonicalList.body.data.items).toHaveLength(1);
    });
  });
});
