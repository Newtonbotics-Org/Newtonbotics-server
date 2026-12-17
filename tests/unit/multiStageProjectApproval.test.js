const express = require('express');
const request = require('supertest');
const mongoose = require('mongoose');
const { errorHandler } = require('../../src/middleware/errorHandler');

jest.mock('../../src/middleware/auth', () => {
  const actual = jest.requireActual('../../src/middleware/auth');
  return {
    ...actual,
    verifyToken: (req, res, next) => {
      if (!req.headers.authorization) {
        return res.status(401).json({ success: false, message: 'Access token required' });
      }
      const id = req.headers['x-test-userid'] || '507f1f77bcf86cd799439011';
      const role = req.headers['x-test-role'] || 'team_member';
      const subroles = String(req.headers['x-test-subroles'] || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      req.user = {
        id,
        _id: id,
        firstName: req.headers['x-test-fname'] || 'Test',
        lastName: req.headers['x-test-lname'] || 'User',
        email: `${id}@example.com`,
        role,
        subroles,
      };
      next();
    },
    optionalAuth: (req, _res, next) => next(),
  };
});

jest.mock('mongoose', () => {
  const actual = jest.requireActual('mongoose');
  return {
    ...actual,
    startSession: jest.fn(async () => ({
      withTransaction: async (fn) => fn(),
      endSession: async () => {},
    })),
  };
});

const mockNotifications = [];
jest.mock('../../src/services/notificationService', () => ({
  createAndSendNotification: jest.fn(async (data) => {
    mockNotifications.push(data);
    return { success: true };
  }),
}));

const mockEmails = [];
jest.mock('../../src/services/emailService', () => ({
  sendProjectRequestStatusEmail: jest.fn(async (data) => {
    mockEmails.push(data);
    return { sent: true };
  }),
}));

const mockUsers = [
  { _id: '507f1f77bcf86cd799439011', firstName: 'Req', lastName: 'User', email: 'req@example.com', role: 'team_member', subroles: [], isActive: true },
  { _id: '507f1f77bcf86cd799439021', firstName: 'Proj', lastName: 'Mgr', email: 'pm@example.com', role: 'team_member', subroles: ['project_manager'], isActive: true },
  { _id: '507f1f77bcf86cd799439022', firstName: 'Fin', lastName: 'Mgr', email: 'fm@example.com', role: 'team_member', subroles: ['finance_manager'], isActive: true },
  { _id: '507f1f77bcf86cd799439023', firstName: 'Inv', lastName: 'Mgr', email: 'im@example.com', role: 'team_member', subroles: ['inventory_manager'], isActive: true },
  { _id: '507f1f77bcf86cd799439024', firstName: 'Lab', lastName: 'Pres', email: 'pres@example.com', role: 'team_member', subroles: ['lab_president'], isActive: true },
  { _id: '507f1f77bcf86cd799439025', firstName: 'Lab', lastName: 'VP', email: 'vp@example.com', role: 'team_member', subroles: ['lab_vice_president'], isActive: true },
];

jest.mock('../../src/models/User', () => ({
  findById: jest.fn((id) => {
    const found = mockUsers.find((u) => String(u._id) === String(id)) || {
      _id: id,
      firstName: 'User',
      lastName: 'Member',
      email: `${id}@example.com`,
      role: 'team_member',
      isActive: true,
    };
    return {
      session: jest.fn(async () => found),
      then: (resolve) => resolve(found),
    };
  }),
  find: jest.fn((filter = {}) => {
    const subList = filter.$or?.[0]?.subroles?.$in || [];
    const matched = mockUsers.filter((u) => u.subroles.some((s) => subList.includes(s)));
    const q = {
      select: jest.fn(() => q),
      lean: jest.fn(async () => matched),
      then: (resolve) => resolve(matched),
    };
    return q;
  }),
}));

const mockRequests = new Map();
jest.mock('../../src/models/ProjectRequest', () => {
  function makeChain(list) {
    const q = {
      populate: jest.fn(() => q),
      limit: jest.fn((n) => makeChain(list.slice(0, n))),
      skip: jest.fn((n) => makeChain(list.slice(n))),
      sort: jest.fn(() => q),
      then: (resolve) => resolve(list),
    };
    return q;
  }

  function wrapDoc(doc) {
    doc.addAuditEntry = function (action, performedBy, changes, reason) {
      if (!Array.isArray(this.auditTrail)) this.auditTrail = [];
      this.auditTrail.push({ action, performedBy, changes, reason, performedAt: new Date() });
    };
    doc.save = async function () {
      mockRequests.set(String(this._id), this);
      return this;
    };
    doc.toObject = function () {
      return { ...this };
    };
    return doc;
  }

  return {
    create: jest.fn(async (data) => {
      const id = new (require('mongoose').Types.ObjectId)().toString();
      const doc = wrapDoc({
        _id: id,
        isDeleted: false,
        auditTrail: [],
        approvalHistory: [],
        teamMembers: [],
        ...data,
      });
      mockRequests.set(id, doc);
      return doc;
    }),
    findOne: jest.fn((filter = {}) => {
      let found = null;
      for (const r of mockRequests.values()) {
        if (filter.isDeleted?.$ne === true && r.isDeleted) continue;
        if (filter._id && String(r._id) !== String(filter._id)) continue;
        found = r;
        break;
      }
      return {
        session: jest.fn(async () => found),
        populate: jest.fn(function () { return this; }),
        then: (resolve) => resolve(found),
      };
    }),
    findById: jest.fn((id) => {
      const found = mockRequests.get(String(id)) || null;
      return {
        session: jest.fn(async () => found),
        then: (resolve) => resolve(found),
      };
    }),
    findOneAndUpdate: jest.fn(async (filter = {}, update = {}) => {
      const doc = mockRequests.get(String(filter._id));
      if (!doc || doc.isDeleted) return null;
      if (filter.status && doc.status !== filter.status) return null;
      for (const [k, cond] of Object.entries(filter)) {
        if (k.startsWith('approvals.')) {
          const slot = k.split('.')[1];
          const curStatus = doc.approvals?.[slot]?.status || 'pending';
          if (cond?.$in && !cond.$in.includes(curStatus)) return null;
        }
      }
      if (update.$set) {
        for (const [k, v] of Object.entries(update.$set)) {
          if (k.startsWith('approvals.')) {
            const slot = k.split('.')[1];
            if (!doc.approvals) doc.approvals = {};
            doc.approvals[slot] = v;
          } else {
            doc[k] = v;
          }
        }
      }
      if (update.$push) {
        for (const [k, v] of Object.entries(update.$push)) {
          if (!Array.isArray(doc[k])) doc[k] = [];
          doc[k].push(v);
        }
      }
      return wrapDoc(doc);
    }),
    find: jest.fn((filter = {}) => {
      const list = Array.from(mockRequests.values()).filter((r) => {
        if (filter.isDeleted?.$ne === true && r.isDeleted) return false;
        if (filter.status) {
          if (typeof filter.status === 'object' && Array.isArray(filter.status.$in)) {
            if (!filter.status.$in.includes(r.status)) return false;
          } else if (r.status !== filter.status) {
            return false;
          }
        }
        if (filter.requestType && r.requestType !== filter.requestType) return false;
        if (filter.currentStage && r.currentStage !== filter.currentStage) return false;
        if (filter.submittedBy && String(r.submittedBy) !== String(filter.submittedBy)) return false;
        if (Array.isArray(filter.$or)) {
          const hit = filter.$or.some((cond) =>
            Object.entries(cond).some(([k, rx]) => rx instanceof RegExp && rx.test(String(r[k] || '')))
          );
          if (!hit) return false;
        }
        return true;
      });
      return makeChain(list);
    }),
    countDocuments: jest.fn(async (filter = {}) => {
      return Array.from(mockRequests.values()).filter((r) => {
        if (filter.isDeleted?.$ne === true && r.isDeleted) return false;
        if (filter.status) {
          if (typeof filter.status === 'object' && Array.isArray(filter.status.$in)) {
            if (!filter.status.$in.includes(r.status)) return false;
          } else if (r.status !== filter.status) {
            return false;
          }
        }
        if (filter.requestType && r.requestType !== filter.requestType) return false;
        if (filter.submittedBy && String(r.submittedBy) !== String(filter.submittedBy)) return false;
        if (Array.isArray(filter.$or)) {
          const hit = filter.$or.some((cond) =>
            Object.entries(cond).some(([k, rx]) => rx instanceof RegExp && rx.test(String(r[k] || '')))
          );
          if (!hit) return false;
        }
        return true;
      }).length;
    }),
  };
});

const mockProjects = new Map();
jest.mock('../../src/models/Project', () => {
  function MockProject(data) {
    Object.assign(this, { _id: new (require('mongoose').Types.ObjectId)().toString(), isPublic: true, createdAt: new Date() }, data);
    this.save = async () => {
      mockProjects.set(String(this._id), { ...this });
      return this;
    };
  }
  MockProject.findOne = jest.fn((filter = {}) => {
    let found = null;
    for (const p of mockProjects.values()) {
      if (filter.sourceProjectRequestId && String(p.sourceProjectRequestId) === String(filter.sourceProjectRequestId)) {
        found = p;
        break;
      }
    }
    return {
      session: jest.fn(async () => found),
      then: (resolve) => resolve(found),
    };
  });
  MockProject.find = jest.fn((filter = {}) => {
    const list = Array.from(mockProjects.values()).filter((p) => {
      if (filter.isPublic !== undefined && p.isPublic !== filter.isPublic) return false;
      if (filter.requestType && p.requestType !== filter.requestType) return false;
      return true;
    });
    const q = {
      populate: jest.fn(() => q),
      limit: jest.fn(() => q),
      skip: jest.fn(() => q),
      sort: jest.fn(() => q),
      lean: jest.fn(async () => list),
      then: (resolve) => resolve(list),
    };
    return q;
  });
  MockProject.countDocuments = jest.fn(async (filter = {}) => {
    return Array.from(mockProjects.values()).filter((p) => {
      if (filter.isPublic !== undefined && p.isPublic !== filter.isPublic) return false;
      if (filter.requestType && p.requestType !== filter.requestType) return false;
      return true;
    }).length;
  });
  return MockProject;
});

const projectRequestsRouter = require('../../src/routes/projectRequests');
const projectsRouter = require('../../src/routes/projects');

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/project-requests', projectRequestsRouter);
  app.use('/api/projects', projectsRouter);
  app.use(errorHandler);
  return app;
}

const VALID_PAYLOAD = {
  requestType: 'startup',
  title: 'Autonomous Warehouse Bot',
  description: 'A detailed autonomous robot startup proposal for smart warehouse logistics.',
  teamSize: 4,
  estimatedDurationMonths: 6,
  budgetEstimate: 15000,
};

const hRequester = { Authorization: 'Bearer t', 'x-test-userid': '507f1f77bcf86cd799439011', 'x-test-role': 'team_member' };
const hPM = { Authorization: 'Bearer t', 'x-test-userid': '507f1f77bcf86cd799439021', 'x-test-role': 'team_member', 'x-test-subroles': 'project_manager' };
const hFM = { Authorization: 'Bearer t', 'x-test-userid': '507f1f77bcf86cd799439022', 'x-test-role': 'team_member', 'x-test-subroles': 'finance_manager' };
const hIM = { Authorization: 'Bearer t', 'x-test-userid': '507f1f77bcf86cd799439023', 'x-test-role': 'team_member', 'x-test-subroles': 'inventory_management' };
const hPres = { Authorization: 'Bearer t', 'x-test-userid': '507f1f77bcf86cd799439024', 'x-test-role': 'team_member', 'x-test-subroles': 'lab_president' };
const hVP = { Authorization: 'Bearer t', 'x-test-userid': '507f1f77bcf86cd799439025', 'x-test-role': 'team_member', 'x-test-subroles': 'lab_vice_president' };
const hPlainAdmin = { Authorization: 'Bearer t', 'x-test-userid': '507f1f77bcf86cd799439099', 'x-test-role': 'admin' };
const hEventMgr = { Authorization: 'Bearer t', 'x-test-userid': '507f1f77bcf86cd799439088', 'x-test-role': 'team_member', 'x-test-subroles': 'event_manager' };

describe('Multi-Stage Project & Startup Approval Workflow', () => {
  beforeEach(() => {
    mockRequests.clear();
    mockProjects.clear();
    mockNotifications.length = 0;
    mockEmails.length = 0;
  });

  test('validates mandatory requestType (project | startup) and initializes Stage 1', async () => {
    const app = makeApp();
    const missingType = await request(app).post('/api/project-requests').set(hRequester).send({
      title: 'Missing Type Request',
      description: 'This description is sufficiently long for validation.',
      teamSize: 2,
      estimatedDurationMonths: 3,
    });
    expect(missingType.status).toBe(400);

    const startupRes = await request(app).post('/api/project-requests').set(hRequester).send(VALID_PAYLOAD);
    expect(startupRes.status).toBe(201);
    expect(startupRes.body.data.item.requestType).toBe('startup');
    expect(startupRes.body.data.item.status).toBe('pending_project_manager');
    expect(startupRes.body.data.item.currentStage).toBe(1);
    expect(mockNotifications.length).toBeGreaterThanOrEqual(1);

    const projectRes = await request(app).post('/api/project-requests').set(hRequester).send({
      ...VALID_PAYLOAD,
      requestType: 'project',
      title: 'Club Rover Project',
    });
    expect(projectRes.status).toBe(201);
    expect(projectRes.body.data.item.requestType).toBe('project');
  });

  test('executes full 5-approver sequential workflow, blocks skipping/bypass/duplicates, and publishes once', async () => {
    const app = makeApp();
    const createRes = await request(app).post('/api/project-requests').set(hRequester).send(VALID_PAYLOAD);
    const id = createRes.body.data.item._id;

    // Pending request must NOT appear in public /api/projects
    let pub = await request(app).get('/api/projects');
    expect(pub.body.data.projects).toHaveLength(0);

    // Stage 2/3 roles, Event Manager, and plain Admin cannot approve Stage 1
    expect((await request(app).post(`/api/project-requests/${id}/approve`).set(hFM).send({})).status).toBe(403);
    expect((await request(app).post(`/api/project-requests/${id}/approve`).set(hPres).send({})).status).toBe(403);
    expect((await request(app).post(`/api/project-requests/${id}/approve`).set(hEventMgr).send({})).status).toBe(403);
    expect((await request(app).post(`/api/project-requests/${id}/approve`).set(hPlainAdmin).send({})).status).toBe(403);

    // Direct status modification via PUT is blocked
    const bypass = await request(app).put(`/api/project-requests/${id}`).set(hPlainAdmin).send({ status: 'approved' });
    expect(bypass.status).toBe(403);

    // Stage 1: Project Manager approves -> Stage 2
    const s1 = await request(app).post(`/api/project-requests/${id}/approve`).set(hPM).send({ reason: 'Feasible' });
    expect(s1.status).toBe(200);
    expect(s1.body.data.nextStatus).toBe('pending_finance_and_inventory');

    // Stage 3 cannot begin before both Stage 2 approvals
    expect((await request(app).post(`/api/project-requests/${id}/approve`).set(hPres).send({})).status).toBe(403);

    // Stage 2: Finance Manager approves -> still Stage 2 until Inventory Manager approves
    const s2a = await request(app).post(`/api/project-requests/${id}/approve`).set(hFM).send({});
    expect(s2a.status).toBe(200);
    expect(s2a.body.data.nextStatus).toBe('pending_finance_and_inventory');

    // Duplicate Finance Manager approval rejected (409)
    const s2aDup = await request(app).post(`/api/project-requests/${id}/approve`).set(hFM).send({});
    expect(s2aDup.status).toBe(409);

    // Stage 3 still blocked with only Finance approval
    expect((await request(app).post(`/api/project-requests/${id}/approve`).set(hPres).send({})).status).toBe(403);

    // Stage 2: Inventory Manager (via inventory_management alias) approves -> Stage 3
    const s2b = await request(app).post(`/api/project-requests/${id}/approve`).set(hIM).send({});
    expect(s2b.status).toBe(200);
    expect(s2b.body.data.nextStatus).toBe('pending_presidential_approval');

    // Stage 3: Lab President approves -> still pending VP
    const s3a = await request(app).post(`/api/project-requests/${id}/approve`).set(hPres).send({});
    expect(s3a.status).toBe(200);
    expect(s3a.body.data.nextStatus).toBe('pending_presidential_approval');
    expect(mockProjects.size).toBe(0);

    // Stage 3: Lab Vice President approves -> Final Approved & Published
    const s3b = await request(app).post(`/api/project-requests/${id}/approve`).set(hVP).send({});
    expect(s3b.status).toBe(200);
    expect(s3b.body.data.nextStatus).toBe('approved');
    expect(s3b.body.data.isFinalApproval).toBe(true);
    expect(s3b.body.data.project.requestType).toBe('startup');
    expect(mockProjects.size).toBe(1);

    // Retrying approval after completion is rejected without duplicate project creation
    const retry = await request(app).post(`/api/project-requests/${id}/approve`).set(hVP).send({});
    expect(retry.status).toBe(409);
    expect(mockProjects.size).toBe(1);

    // Public /api/projects now includes the published startup
    pub = await request(app).get('/api/projects');
    expect(pub.body.data.projects).toHaveLength(1);
    expect(pub.body.data.projects[0].requestType).toBe('startup');
  });

  test('enforces mandatory rejection reason, stops workflow at any stage, and prevents post-rejection approval', async () => {
    const app = makeApp();
    const createRes = await request(app).post('/api/project-requests').set(hRequester).send(VALID_PAYLOAD);
    const id = createRes.body.data.item._id;

    // Empty rejection reason rejected (400)
    const emptyRej = await request(app).post(`/api/project-requests/${id}/reject`).set(hPM).send({ reason: '  ' });
    expect(emptyRej.status).toBe(400);

    // Advance to Stage 2
    await request(app).post(`/api/project-requests/${id}/approve`).set(hPM).send({});

    // Finance Manager rejects at Stage 2
    const rej = await request(app)
      .post(`/api/project-requests/${id}/reject`)
      .set(hFM)
      .send({ reason: 'Budget exceeds quarterly cap' });
    expect(rej.status).toBe(200);
    expect(rej.body.data.request.status).toBe('rejected');
    expect(rej.body.data.request.rejection.reason).toBe('Budget exceeds quarterly cap');

    // Subsequent approvals fail (409) and never publish
    const postRej = await request(app).post(`/api/project-requests/${id}/approve`).set(hIM).send({});
    expect(postRej.status).toBe(409);
    expect(mockProjects.size).toBe(0);
    expect(mockEmails.some((e) => e.newStatus === 'rejected')).toBe(true);
  });

  test('prevents self-approval when requester holds the stage subrole', async () => {
    const app = makeApp();
    // Project Manager submits their own request
    const createRes = await request(app).post('/api/project-requests').set(hPM).send(VALID_PAYLOAD);
    const id = createRes.body.data.item._id;

    // Self-approval at Stage 1 is blocked (403)
    const selfApprove = await request(app).post(`/api/project-requests/${id}/approve`).set(hPM).send({});
    expect(selfApprove.status).toBe(403);
  });

  test('supports pendingMyApproval and requestType filtering', async () => {
    const app = makeApp();
    await request(app).post('/api/project-requests').set(hRequester).send(VALID_PAYLOAD);
    await request(app).post('/api/project-requests').set(hRequester).send({
      ...VALID_PAYLOAD,
      requestType: 'project',
      title: 'Standard Robotics Build',
    });

    const pmQueue = await request(app).get('/api/project-requests?pendingMyApproval=true').set(hPM);
    expect(pmQueue.status).toBe(200);
    expect(pmQueue.body.data.items).toHaveLength(2);

    const fmQueue = await request(app).get('/api/project-requests?pendingMyApproval=true').set(hFM);
    expect(fmQueue.status).toBe(200);
    expect(fmQueue.body.data.items).toHaveLength(0);

    const startupOnly = await request(app).get('/api/project-requests?requestType=startup').set(hPlainAdmin);
    expect(startupOnly.status).toBe(200);
    expect(startupOnly.body.data.items).toHaveLength(1);
    expect(startupOnly.body.data.stats).toEqual(
      expect.objectContaining({
        total: 2,
        pendingProjectManager: 2,
        pendingFinanceAndInventory: 0,
        pendingPresidentialApproval: 0,
        approved: 0,
        rejected: 0,
      })
    );

    const searchRes = await request(app).get('/api/project-requests?search=Standard').set(hPlainAdmin);
    expect(searchRes.status).toBe(200);
    expect(searchRes.body.data.items).toHaveLength(1);
    expect(searchRes.body.data.items[0].title).toBe('Standard Robotics Build');
  });
});
