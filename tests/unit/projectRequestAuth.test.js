const express = require('express');
const request = require('supertest');
const { errorHandler } = require('../../src/middleware/errorHandler');
const ProjectRequest = require('../../src/models/ProjectRequest');

jest.mock('../../src/middleware/auth', () => {
  const verifyToken = (req, res, next) => {
    if (!req.headers.authorization) return res.status(401).json({ success: false, error: { message: 'Authentication required' } });
    const permissions = req.headers['x-test-permissions']
      ? String(req.headers['x-test-permissions']).split(',').map(p => p.trim()).filter(Boolean)
      : [];
    req.user = {
      id: req.headers['x-test-user-id'] || '507f1f77bcf86cd799439012',
      role: req.headers['x-test-role'] || 'student',
      permissions,
    };
    next();
  };
  const requireMentor = (req, res, next) => {
    if (!['mentor', 'researcher', 'admin'].includes(req.user?.role)) {
      return res.status(403).json({ success: false });
    }
    next();
  };
  return {
    verifyToken,
    requireTeamMember: verifyToken,
    requireMentor,
    requireAdmin: requireMentor,
    requireAdminPageAccess: () => requireMentor,
    hasAdminPagePermission: (user) => ['mentor', 'researcher', 'admin'].includes(user?.role),
  };
});

jest.mock('../../src/models/ProjectRequest', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  countDocuments: jest.fn(),
}));

jest.mock('../../src/models/Project', () => jest.fn());
jest.mock('../../src/models/User', () => ({ findById: jest.fn() }));
jest.mock('../../src/services/emailService', () => ({ sendProjectRequestStatusEmail: jest.fn() }));
jest.mock('../../src/utils/upload', () => ({ uploadProjectDocument: (_req, _res, next) => next() }));

const projectRequestsRouter = require('../../src/routes/projectRequests');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/project-requests', projectRequestsRouter);
  app.use(errorHandler);
  return app;
}

function mockFindChain(result) {
  const chain = {
    populate: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    sort: jest.fn().mockResolvedValue(result),
  };
  return chain;
}

function mockFindOneChain(result) {
  const chain = {
    populate: jest.fn().mockReturnThis(),
    then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
  };
  return chain;
}

describe('project requests read authorization (SEC-01)', () => {
  const ownerId = '507f1f77bcf86cd799439012';
  const otherUserId = '507f1f77bcf86cd799439099';
  const requestId = '507f1f77bcf86cd799439088';

  const sampleRequest = {
    _id: requestId,
    title: 'Autonomous Rover Proposal',
    description: 'Detailed proposal for building an autonomous rover.',
    submittedBy: { _id: ownerId, firstName: 'Aarush', lastName: 'Gupta', email: 'owner@example.com', role: 'student' },
    status: 'pending',
    isDeleted: false,
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('GET /project-requests/:id', () => {
    it('rejects unauthenticated requests with 401', async () => {
      const app = createApp();
      const res = await request(app).get(`/project-requests/${requestId}`);
      expect(res.status).toBe(401);
      expect(ProjectRequest.findOne).not.toHaveBeenCalled();
    });

    it('allows the request owner to view their own request', async () => {
      ProjectRequest.findOne.mockReturnValue(mockFindOneChain(sampleRequest));
      const app = createApp();

      const res = await request(app)
        .get(`/project-requests/${requestId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', ownerId)
        .set('x-test-role', 'student');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.item._id).toBe(requestId);
      expect(ProjectRequest.findOne).toHaveBeenCalledWith({
        _id: requestId,
        isDeleted: { $ne: true },
      });
    });

    it('denies another non-mentor user with 403', async () => {
      ProjectRequest.findOne.mockReturnValue(mockFindOneChain(sampleRequest));
      const app = createApp();

      const res = await request(app)
        .get(`/project-requests/${requestId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', otherUserId)
        .set('x-test-role', 'team_member');

      expect(res.status).toBe(403);
      expect(res.body.success).toBe(false);
    });

    it.each(['mentor', 'researcher', 'admin'])('allows %s role to view any non-deleted request', async (role) => {
      ProjectRequest.findOne.mockReturnValue(mockFindOneChain(sampleRequest));
      const app = createApp();

      const res = await request(app)
        .get(`/project-requests/${requestId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', otherUserId)
        .set('x-test-role', role);

      expect(res.status).toBe(200);
      expect(res.body.data.item._id).toBe(requestId);
    });

    it('allows user with system:admin permission to view any non-deleted request', async () => {
      ProjectRequest.findOne.mockReturnValue(mockFindOneChain(sampleRequest));
      const app = createApp();

      const res = await request(app)
        .get(`/project-requests/${requestId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', otherUserId)
        .set('x-test-role', 'team_member')
        .set('x-test-permissions', 'system:admin');

      expect(res.status).toBe(200);
    });

    it('returns 404 for soft-deleted requests even for admin or owner', async () => {
      ProjectRequest.findOne.mockReturnValue(mockFindOneChain(null));
      const app = createApp();

      const res = await request(app)
        .get(`/project-requests/${requestId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', ownerId)
        .set('x-test-role', 'admin');

      expect(res.status).toBe(404);
      expect(ProjectRequest.findOne).toHaveBeenCalledWith({
        _id: requestId,
        isDeleted: { $ne: true },
      });
    });

    it('returns 404 if a soft-deleted document is returned by the query', async () => {
      ProjectRequest.findOne.mockReturnValue(mockFindOneChain({ ...sampleRequest, isDeleted: true }));
      const app = createApp();

      const res = await request(app)
        .get(`/project-requests/${requestId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', ownerId)
        .set('x-test-role', 'admin');

      expect(res.status).toBe(404);
    });
  });

  describe('GET /project-requests', () => {
    it('rejects unauthenticated list requests with 401', async () => {
      const app = createApp();
      const res = await request(app).get('/project-requests');
      expect(res.status).toBe(401);
      expect(ProjectRequest.find).not.toHaveBeenCalled();
    });

    it('scopes list queries to the authenticated user for non-mentor/non-admin roles', async () => {
      ProjectRequest.find.mockReturnValue(mockFindChain([sampleRequest]));
      ProjectRequest.countDocuments.mockResolvedValue(1);
      const app = createApp();

      const res = await request(app)
        .get('/project-requests?status=pending')
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', ownerId)
        .set('x-test-role', 'student');

      expect(res.status).toBe(200);
      expect(ProjectRequest.find).toHaveBeenCalledWith({
        isDeleted: { $ne: true },
        status: 'pending',
        submittedBy: ownerId,
      });
      expect(ProjectRequest.countDocuments).toHaveBeenCalledWith({
        isDeleted: { $ne: true },
        status: 'pending',
        submittedBy: ownerId,
      });
    });

    it('rejects non-mentor/non-admin users querying another user via submittedBy with 403', async () => {
      const app = createApp();

      const res = await request(app)
        .get(`/project-requests?submittedBy=${otherUserId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', ownerId)
        .set('x-test-role', 'team_member');

      expect(res.status).toBe(403);
      expect(ProjectRequest.find).not.toHaveBeenCalled();
    });

    it('allows mentors and admins to list all non-deleted requests and filter by submittedBy', async () => {
      ProjectRequest.find.mockReturnValue(mockFindChain([sampleRequest]));
      ProjectRequest.countDocuments.mockResolvedValue(1);
      const app = createApp();

      const res = await request(app)
        .get(`/project-requests?submittedBy=${ownerId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', otherUserId)
        .set('x-test-role', 'mentor');

      expect(res.status).toBe(200);
      expect(ProjectRequest.find).toHaveBeenCalledWith({
        isDeleted: { $ne: true },
        submittedBy: ownerId,
      });
    });
  });
});
