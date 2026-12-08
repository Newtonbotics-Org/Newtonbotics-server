const express = require('express');
const request = require('supertest');
const { errorHandler } = require('../../src/middleware/errorHandler');
const auth = require('../../src/middleware/auth');
const Event = require('../../src/models/Event');

const splitHeader = (req, name) =>
  req.headers[name]
    ? String(req.headers[name]).split(',').map((v) => v.trim()).filter(Boolean)
    : [];

jest.spyOn(auth, 'optionalAuth').mockImplementation((req, _res, next) => {
  if (req.headers.authorization) {
    req.user = {
      id: req.headers['x-test-user-id'] || '507f1f77bcf86cd799439011',
      role: req.headers['x-test-role'] || 'student',
      permissions: splitHeader(req, 'x-test-permissions'),
      subroles: splitHeader(req, 'x-test-subroles'),
    };
  }
  next();
});

jest.spyOn(auth, 'verifyToken').mockImplementation((req, res, next) => {
  if (!req.headers.authorization) {
    return res.status(401).json({ success: false });
  }
  req.user = {
    id: req.headers['x-test-user-id'] || '507f1f77bcf86cd799439011',
    role: req.headers['x-test-role'] || 'admin',
    permissions: splitHeader(req, 'x-test-permissions'),
    subroles: splitHeader(req, 'x-test-subroles'),
  };
  next();
});

jest.mock('../../src/models/Event', () => ({
  find: jest.fn(),
  countDocuments: jest.fn(),
  findById: jest.fn(),
  findByIdAndDelete: jest.fn(),
  create: jest.fn(),
}));
jest.mock('../../src/models/News', () => ({
  find: jest.fn(),
}));

const eventsRouter = require('../../src/routes/events');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/events', eventsRouter);
  app.use(errorHandler);
  return app;
}

describe('INC-01: Events API completion, authorization, and visibility', () => {
  const eventId = '507f1f77bcf86cd799439055';
  const missingId = '507f1f77bcf86cd799439099';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  function makeEventDoc(overrides = {}) {
    const doc = {
      _id: eventId,
      title: 'Robotics Summit',
      description: 'Annual robotics technical summit.',
      type: 'seminar',
      startDate: new Date('2026-12-20T10:00:00Z'),
      endDate: new Date('2026-12-20T17:00:00Z'),
      startTime: '10:00',
      endTime: '17:00',
      status: 'upcoming',
      isFeatured: false,
      currentRegistrations: 2,
      maxCapacity: 50,
      featureOptions: { showInNav: false, navOrder: 0 },
      registrations: [
        { userId: { _id: 'u1', firstName: 'A', lastName: 'B', email: 'a@example.com' }, attendanceStatus: 'registered' },
        { userId: { _id: 'u2', firstName: 'C', lastName: 'D', email: 'c@example.com' }, attendanceStatus: 'attended' },
      ],
      calculateStatus: jest.fn().mockReturnValue('upcoming'),
      save: jest.fn().mockResolvedValue(undefined),
      toObject() {
        return {
          _id: this._id,
          title: this.title,
          status: this.status,
          isFeatured: this.isFeatured,
          featureOptions: this.featureOptions,
          registrations: this.registrations,
        };
      },
      ...overrides,
    };
    return doc;
  }

  describe('PATCH /api/events/:id/status', () => {
    it('requires authentication and mentor+ role', async () => {
      const app = createApp();
      expect((await request(app).patch(`/api/events/${eventId}/status`).send({ status: 'cancelled' })).status).toBe(401);
      expect(
        (
          await request(app)
            .patch(`/api/events/${eventId}/status`)
            .set('Authorization', 'Bearer token')
            .set('x-test-role', 'team_member')
            .send({ status: 'cancelled' })
        ).status
      ).toBe(403);
    });

    it('validates status enum and returns 404 when event does not exist', async () => {
      const app = createApp();
      expect(
        (
          await request(app)
            .patch(`/api/events/${eventId}/status`)
            .set('Authorization', 'Bearer token')
            .set('x-test-role', 'mentor')
            .send({ status: 'invalid' })
        ).status
      ).toBe(400);

      Event.findById.mockResolvedValue(null);
      expect(
        (
          await request(app)
            .patch(`/api/events/${missingId}/status`)
            .set('Authorization', 'Bearer token')
            .set('x-test-role', 'admin')
            .send({ status: 'cancelled' })
        ).status
      ).toBe(404);
    });

    it('updates status for authorized mentor/admin', async () => {
      const doc = makeEventDoc();
      Event.findById.mockResolvedValue(doc);

      const res = await request(createApp())
        .patch(`/api/events/${eventId}/status`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'mentor')
        .send({ status: 'cancelled', currentRegistrations: 999 });

      expect(res.status).toBe(200);
      expect(doc.status).toBe('cancelled');
      expect(doc.currentRegistrations).toBe(2);
      expect(doc.save).toHaveBeenCalledTimes(1);
    });
  });

  describe('POST /api/events/:id/feature', () => {
    it('enforces authz and requires navLabel when showInNav is true', async () => {
      const app = createApp();
      expect(
        (
          await request(app)
            .post(`/api/events/${eventId}/feature`)
            .set('Authorization', 'Bearer token')
            .set('x-test-role', 'student')
            .send({ isFeatured: true })
        ).status
      ).toBe(403);

      Event.findById.mockResolvedValue(makeEventDoc());
      const missingLabel = await request(app)
        .post(`/api/events/${eventId}/feature`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'admin')
        .send({ featureOptions: { showInNav: true } });
      expect(missingLabel.status).toBe(400);
    });

    it('updates isFeatured and featureOptions without allowing mass assignment', async () => {
      const doc = makeEventDoc();
      Event.findById.mockResolvedValue(doc);

      const res = await request(createApp())
        .post(`/api/events/${eventId}/feature`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'admin')
        .send({
          isFeatured: true,
          featureOptions: { showInNav: true, navLabel: 'Summit', navOrder: 1 },
          currentRegistrations: 999,
        });

      expect(res.status).toBe(200);
      expect(doc.isFeatured).toBe(true);
      expect(doc.featureOptions).toEqual({ showInNav: true, navLabel: 'Summit', navOrder: 1 });
      expect(doc.currentRegistrations).toBe(2);
      expect(doc.save).toHaveBeenCalledTimes(1);
    });
  });

  describe('GET /api/events/:id/registrations', () => {
    it('blocks unauthorized users and returns paginated/filtered registrations for mentor/admin', async () => {
      const app = createApp();
      expect((await request(app).get(`/api/events/${eventId}/registrations`)).status).toBe(401);
      expect(
        (
          await request(app)
            .get(`/api/events/${eventId}/registrations`)
            .set('Authorization', 'Bearer token')
            .set('x-test-role', 'student')
        ).status
      ).toBe(403);

      const doc = makeEventDoc();
      Event.findById.mockReturnValue({
        select: jest.fn().mockReturnThis(),
        populate: jest.fn().mockResolvedValue(doc),
      });

      const res = await request(app)
        .get(`/api/events/${eventId}/registrations?attendanceStatus=attended`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'mentor');

      expect(res.status).toBe(200);
      expect(res.body.data.items).toHaveLength(1);
      expect(res.body.data.items[0].attendanceStatus).toBe('attended');
      expect(res.body.data.pagination.total).toBe(1);
    });
  });

  describe('Event visibility and delete behavior', () => {
    it('strips registrations from public GET /api/events/:id while preserving them for mentors/admins', async () => {
      const doc = makeEventDoc();
      Event.findById.mockReturnValue({
        select: jest.fn().mockResolvedValue(doc),
        then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject),
      });
      const app = createApp();

      const publicRes = await request(app).get(`/api/events/${eventId}`);
      expect(publicRes.status).toBe(200);
      expect(publicRes.body.data.item).not.toHaveProperty('registrations');

      const adminRes = await request(app)
        .get(`/api/events/${eventId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'admin');
      expect(adminRes.status).toBe(200);
      expect(adminRes.body.data.item.registrations).toHaveLength(2);
    });

    it('restricts DELETE /api/events/:id to admin and returns 404 for missing events', async () => {
      const app = createApp();
      expect(
        (
          await request(app)
            .delete(`/api/events/${eventId}`)
            .set('Authorization', 'Bearer token')
            .set('x-test-role', 'mentor')
        ).status
      ).toBe(403);

      Event.findByIdAndDelete.mockResolvedValue(null);
      expect(
        (
          await request(app)
            .delete(`/api/events/${missingId}`)
            .set('Authorization', 'Bearer token')
            .set('x-test-role', 'admin')
        ).status
      ).toBe(404);
    });
  });

  describe('event_manager subrole and registration privacy', () => {
    it('allows team_member with event_manager subrole to access status, feature, and registrations endpoints', async () => {
      const doc = makeEventDoc();
      Event.findById.mockReturnValue({
        select: jest.fn().mockReturnThis(),
        populate: jest.fn().mockResolvedValue(doc),
        then: (resolve, reject) => Promise.resolve(doc).then(resolve, reject),
      });
      const app = createApp();

      const statusRes = await request(app)
        .patch(`/api/events/${eventId}/status`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'team_member')
        .set('x-test-subroles', 'event_manager')
        .send({ status: 'cancelled' });
      expect(statusRes.status).toBe(200);

      const featureRes = await request(app)
        .post(`/api/events/${eventId}/feature`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'team_member')
        .set('x-test-subroles', 'event_manager')
        .send({ isFeatured: true });
      expect(featureRes.status).toBe(200);

      const regRes = await request(app)
        .get(`/api/events/${eventId}/registrations`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'team_member')
        .set('x-test-subroles', 'event_manager');
      expect(regRes.status).toBe(200);
      expect(regRes.body.data.items).toHaveLength(2);
    });

    it('keeps POST /api/events and DELETE /api/events/:id restricted from unauthorized roles (finance_manager, student)', async () => {
      const app = createApp();
      const createRes = await request(app)
        .post('/api/events')
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'team_member')
        .set('x-test-subroles', 'finance_manager')
        .send({ title: 'Test', description: 'Long enough description', type: 'seminar', startDate: '2026-12-20', endDate: '2026-12-21' });
      expect(createRes.status).toBe(403);

      const studentStatus = await request(app)
        .patch(`/api/events/${eventId}/status`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'student')
        .set('x-test-subroles', 'event_manager')
        .send({ status: 'cancelled' });
      expect(studentStatus.status).toBe(403);
    });

    it('strips registrations from GET /api/events and GET /api/events/navigation for public/student callers, and exposes them to system:admin', async () => {
      const doc = makeEventDoc();
      const findChain = {
        select: jest.fn().mockReturnThis(),
        populate: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        skip: jest.fn().mockReturnThis(),
        sort: jest.fn().mockReturnThis(),
        then: (resolve, reject) => Promise.resolve([doc]).then(resolve, reject),
      };
      Event.find.mockReturnValue(findChain);
      Event.countDocuments.mockResolvedValue(1);
      const News = require('../../src/models/News');
      News.find.mockReturnValue({
        select: jest.fn().mockReturnThis(),
        populate: jest.fn().mockReturnThis(),
        sort: jest.fn().mockResolvedValue([]),
      });

      const app = createApp();
      const navPublic = await request(app).get('/api/events/navigation');
      expect(navPublic.status).toBe(200);
      expect(navPublic.body.data.items[0]).not.toHaveProperty('registrations');

      const listStudent = await request(app)
        .get('/api/events')
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'student');
      expect(listStudent.status).toBe(200);
      expect(listStudent.body.data.items[0]).not.toHaveProperty('registrations');

      const listSysAdmin = await request(app)
        .get('/api/events')
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'team_member')
        .set('x-test-permissions', 'system:admin');
      expect(listSysAdmin.status).toBe(200);
      expect(listSysAdmin.body.data.items[0].registrations).toHaveLength(2);
    });
  });
});
