const express = require('express');
const request = require('supertest');
const { errorHandler } = require('../../src/middleware/errorHandler');
const auth = require('../../src/middleware/auth');
const Workshop = require('../../src/models/Workshop');
const ProjectRequest = require('../../src/models/ProjectRequest');
const ContactSubmission = require('../../src/models/ContactSubmission');
const User = require('../../src/models/User');

const userAId = '507f1f77bcf86cd799439011';
const instructorId = '507f1f77bcf86cd799439022';
const workshopId = '507f1f77bcf86cd799439033';
const prId = '507f1f77bcf86cd799439044';
const contactId = '507f1f77bcf86cd799439055';

jest.spyOn(auth, 'verifyToken').mockImplementation((req, res, next) => {
  if (!req.headers.authorization) {
    return res.status(401).json({ success: false, error: { message: 'Authentication required' } });
  }
  const permissions = req.headers['x-test-permissions']
    ? String(req.headers['x-test-permissions']).split(',').map((p) => p.trim()).filter(Boolean)
    : [];
  req.user = {
    id: req.headers['x-test-user-id'] || userAId,
    role: req.headers['x-test-role'] || 'student',
    email: 'user@example.com',
    permissions,
  };
  next();
});

jest.mock('../../src/models/Workshop', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndUpdate: jest.fn(),
  countDocuments: jest.fn(),
  create: jest.fn(),
  updateOne: jest.fn(),
}));

jest.mock('../../src/models/ProjectRequest', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
  findByIdAndUpdate: jest.fn(),
}));

jest.mock('../../src/models/ContactSubmission', () => {
  const ctor = jest.fn(function ContactDoc(data) {
    Object.assign(this, data);
    this._id = contactId;
    this.createdAt = new Date('2026-01-01T00:00:00Z');
    this.save = jest.fn().mockResolvedValue(this);
  });
  ctor.find = jest.fn();
  ctor.findById = jest.fn();
  ctor.findByIdAndUpdate = jest.fn();
  ctor.findByIdAndDelete = jest.fn();
  ctor.countDocuments = jest.fn();
  return ctor;
});

jest.mock('../../src/models/User', () => ({
  findById: jest.fn(),
}));

jest.mock('../../src/services/emailService', () => ({
  sendWorkshopRegistrationEmail: jest.fn().mockResolvedValue(undefined),
  sendProjectRequestStatusEmail: jest.fn().mockResolvedValue(undefined),
  sendContactAcknowledgement: jest.fn().mockResolvedValue(undefined),
  sendContactNotificationToAdmin: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  logError: jest.fn(),
}));

const workshopsRouter = require('../../src/routes/workshops');
const projectRequestsRouter = require('../../src/routes/projectRequests');
const contactRouter = require('../../src/routes/contact');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/workshops', workshopsRouter);
  app.use('/api/project-requests', projectRequestsRouter);
  app.use('/api/contact', contactRouter);
  app.use(errorHandler);
  return app;
}

describe('BUG-07 (Workshop validation) and WF-03 (ProjectRequest & Contact)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Workshop.findOne.mockResolvedValue(null);
  });

  describe('BUG-07: Workshop duplicate and capacity validation', () => {
    const validWorkshopPayload = {
      title: 'ROS2 Navigation Bootcamp',
      description: 'Hands-on autonomous navigation workshop using Nav2 and Gazebo.',
      instructorId,
      level: 'intermediate',
      maxParticipants: 25,
      startDate: '2026-05-10T10:00:00.000Z',
      endDate: '2026-05-10T14:00:00.000Z',
    };

    it('rejects duplicate workshop creation with 409', async () => {
      Workshop.findOne.mockResolvedValue({ _id: workshopId, title: validWorkshopPayload.title });

      const res = await request(createApp())
        .post('/api/workshops')
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'mentor')
        .send(validWorkshopPayload);

      expect(res.status).toBe(409);
      expect(Workshop.create).not.toHaveBeenCalled();
    });

    it('rejects invalid capacity (0, negative, fractional, >10000) and invalid dates (endDate <= startDate)', async () => {
      const app = createApp();
      for (const badCap of [0, -5, 2.5, 10001]) {
        const res = await request(app)
          .post('/api/workshops')
          .set('Authorization', 'Bearer token')
          .set('x-test-role', 'mentor')
          .send({ ...validWorkshopPayload, maxParticipants: badCap });
        expect(res.status).toBe(400);
      }

      const badDateRes = await request(app)
        .post('/api/workshops')
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'mentor')
        .send({
          ...validWorkshopPayload,
          startDate: '2026-05-10T14:00:00.000Z',
          endDate: '2026-05-10T10:00:00.000Z',
        });
      expect(badDateRes.status).toBe(400);
    });

    it('prevents reducing maxParticipants below existing registered participants and invalid status transitions', async () => {
      Workshop.findById.mockResolvedValue({
        _id: workshopId,
        title: 'ROS2 Navigation Bootcamp',
        instructorId,
        startDate: new Date('2026-05-10T10:00:00.000Z'),
        endDate: new Date('2026-05-10T14:00:00.000Z'),
        maxParticipants: 20,
        currentParticipants: 10,
        status: 'completed',
        registrations: Array.from({ length: 10 }, (_, idx) => ({
          userId: `507f1f77bcf86cd79943910${idx}`,
          attendanceStatus: 'registered',
        })),
      });

      const app = createApp();
      const capRes = await request(app)
        .put(`/api/workshops/${workshopId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'admin')
        .send({ maxParticipants: 5 });
      expect(capRes.status).toBe(400);
      expect(Workshop.findByIdAndUpdate).not.toHaveBeenCalled();

      const statusRes = await request(app)
        .put(`/api/workshops/${workshopId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'admin')
        .send({ status: 'upcoming' });
      expect(statusRes.status).toBe(400);
    });

    it('enforces capacity and duplicate registration atomically on POST /:id/register', async () => {
      Workshop.findOneAndUpdate.mockResolvedValue(null);
      Workshop.findById.mockReturnValue({
        select: jest.fn().mockResolvedValue({
          _id: workshopId,
          status: 'upcoming',
          maxParticipants: 10,
          currentParticipants: 10,
          registrations: [],
        }),
      });

      const fullRes = await request(createApp())
        .post(`/api/workshops/${workshopId}/register`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', userAId);
      expect(fullRes.status).toBe(409);
      expect(fullRes.body.message).toMatch(/maximum capacity/i);

      Workshop.findById.mockReturnValue({
        select: jest.fn().mockResolvedValue({
          _id: workshopId,
          status: 'upcoming',
          maxParticipants: 10,
          currentParticipants: 5,
          registrations: [{ userId: userAId }],
        }),
      });
      const dupRes = await request(createApp())
        .post(`/api/workshops/${workshopId}/register`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', userAId);
      expect(dupRes.status).toBe(409);
      expect(dupRes.body.message).toMatch(/already registered/i);
    });
  });

  describe('WF-03: ProjectRequest mass assignment & Contact validation', () => {
    it('strips protected status/review/audit fields when owner updates a project request', async () => {
      const savedMock = {
        _id: prId,
        title: 'Updated Autonomous Rover',
        submittedBy: userAId,
        status: 'pending',
        auditTrail: [],
        addAuditEntry: jest.fn(),
        save: jest.fn().mockResolvedValue(undefined),
      };
      ProjectRequest.findById.mockResolvedValue(savedMock);
      ProjectRequest.findByIdAndUpdate.mockReturnValue({
        populate: jest.fn().mockReturnValue({
          populate: jest.fn().mockReturnValue({
            populate: jest.fn().mockResolvedValue(savedMock),
          }),
        }),
      });

      const res = await request(createApp())
        .put(`/api/project-requests/${prId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-user-id', userAId)
        .set('x-test-role', 'student')
        .send({
          title: 'Updated Autonomous Rover',
          reviewedBy: instructorId,
          approvalDate: '2026-01-01T00:00:00.000Z',
          isDeleted: true,
          auditTrail: [{ action: 'approved' }],
        });

      expect(res.status).toBe(200);
      expect(savedMock.title).toBe('Updated Autonomous Rover');
      expect(savedMock.status).toBe('pending');
      expect(savedMock.reviewedBy).toBeUndefined();
      expect(savedMock.approvalDate).toBeUndefined();
      expect(savedMock.isDeleted).toBeUndefined();
      expect(savedMock.auditTrail).toEqual([]);
    });

    it('rejects non-string injection payloads and invalid emails on POST /api/contact/submit', async () => {
      const app = createApp();
      const injectionRes = await request(app)
        .post('/api/contact/submit')
        .send({
          name: { $gt: '' },
          email: 'user@example.com',
          subject: ['Bad'],
          message: 'Hello',
        });
      expect(injectionRes.status).toBe(400);

      const badEmailRes = await request(app)
        .post('/api/contact/submit')
        .send({
          name: 'Alice',
          email: 'not-an-email',
          subject: 'Question',
          message: 'Hello there',
        });
      expect(badEmailRes.status).toBe(400);

      const okRes = await request(app)
        .post('/api/contact/submit')
        .send({
          name: 'Alice',
          email: 'ALICE@example.com',
          subject: 'Lab visit',
          message: 'Can I visit the robotics lab?',
        });
      expect(okRes.status).toBe(201);
    });

    it('rejects invalid submission ID and invalid status updates on Contact admin routes', async () => {
      const app = createApp();
      const unauthRes = await request(app).get('/api/contact/submissions');
      expect(unauthRes.status).toBe(401);

      const badIdRes = await request(app)
        .get('/api/contact/submissions/not-a-valid-id')
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'admin');
      expect(badIdRes.status).toBe(400);

      const badStatusRes = await request(app)
        .put(`/api/contact/submissions/${contactId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'admin')
        .send({ status: 'hacked_status' });
      expect(badStatusRes.status).toBe(400);
    });
  });
});
