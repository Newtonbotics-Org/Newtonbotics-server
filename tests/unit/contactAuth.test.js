const express = require('express');
const request = require('supertest');
const { errorHandler } = require('../../src/middleware/errorHandler');

jest.mock('../../src/middleware/auth', () => ({
  verifyToken: (req, res, next) => {
    if (!req.headers.authorization) {
      return res.status(401).json({ success: false, message: 'Access token required' });
    }
    req.user = {
      id: req.headers['x-test-user-id'] || '507f1f77bcf86cd799439011',
      role: req.headers['x-test-role'] || 'student',
    };
    next();
  },
  requireAdmin: (req, res, next) =>
    req.user?.role === 'admin'
      ? next()
      : res.status(403).json({ success: false, message: 'Admin access required' }),
  requireAdminPageAccess: (_pageKey) => (req, res, next) =>
    req.user?.role === 'admin'
      ? next()
      : res.status(403).json({ success: false, message: 'Admin access required' }),
}));

const mockSave = jest.fn();
const MockContactSubmission = jest.fn(function (data) {
  Object.assign(this, data);
  this._id = '507f1f77bcf86cd799439099';
  this.createdAt = new Date('2026-01-01T00:00:00.000Z');
  this.save = mockSave;
});
MockContactSubmission.find = jest.fn();
MockContactSubmission.countDocuments = jest.fn();
MockContactSubmission.findById = jest.fn();
MockContactSubmission.findByIdAndUpdate = jest.fn();
MockContactSubmission.findByIdAndDelete = jest.fn();
MockContactSubmission.aggregate = jest.fn();

jest.mock('../../src/models/ContactSubmission', () => MockContactSubmission);
jest.mock('../../src/services/emailService', () => ({
  sendContactAcknowledgement: jest.fn().mockResolvedValue(undefined),
  sendContactNotificationToAdmin: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const contactRouter = require('../../src/routes/contact');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/contact', contactRouter);
  app.use(errorHandler);
  return app;
}

function makeQuery(result) {
  const q = {
    sort: jest.fn(() => q),
    limit: jest.fn(() => q),
    skip: jest.fn(() => q),
    populate: jest.fn(() => q),
    then(resolve) {
      resolve(result);
    },
  };
  return q;
}

describe('Contact routes authentication and authorization', () => {
  const submissionId = '507f1f77bcf86cd799439099';

  beforeEach(() => {
    jest.clearAllMocks();
    mockSave.mockResolvedValue(undefined);
    MockContactSubmission.find.mockReturnValue(makeQuery([]));
    MockContactSubmission.countDocuments.mockResolvedValue(0);
    MockContactSubmission.findById.mockReturnValue(makeQuery({ _id: submissionId, name: 'Visitor' }));
    MockContactSubmission.findByIdAndUpdate.mockReturnValue(makeQuery({ _id: submissionId, status: 'resolved' }));
    MockContactSubmission.findByIdAndDelete.mockResolvedValue({ _id: submissionId });
    MockContactSubmission.aggregate.mockResolvedValue([]);
  });

  test('public POST /api/contact/submit succeeds without authentication', async () => {
    const res = await request(createApp())
      .post('/api/contact/submit')
      .send({
        name: 'Jane Doe',
        email: 'jane@example.com',
        subject: 'Join Robotics',
        message: 'How can I join the club?',
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(mockSave).toHaveBeenCalledTimes(1);
  });

  test('rejects unauthenticated requests to all admin contact endpoints with 401', async () => {
    const app = createApp();

    expect((await request(app).get('/api/contact/submissions')).status).toBe(401);
    expect((await request(app).get(`/api/contact/submissions/${submissionId}`)).status).toBe(401);
    expect((await request(app).put(`/api/contact/submissions/${submissionId}`).send({ status: 'resolved' })).status).toBe(401);
    expect((await request(app).delete(`/api/contact/submissions/${submissionId}`)).status).toBe(401);
    expect((await request(app).get('/api/contact/stats')).status).toBe(401);
  });

  test('rejects non-admin authenticated requests to all admin contact endpoints with 403', async () => {
    const app = createApp();
    const headers = { Authorization: 'Bearer member-token', 'x-test-role': 'team_member' };

    expect((await request(app).get('/api/contact/submissions').set(headers)).status).toBe(403);
    expect((await request(app).get(`/api/contact/submissions/${submissionId}`).set(headers)).status).toBe(403);
    expect((await request(app).put(`/api/contact/submissions/${submissionId}`).set(headers).send({ status: 'resolved' })).status).toBe(403);
    expect((await request(app).delete(`/api/contact/submissions/${submissionId}`).set(headers)).status).toBe(403);
    expect((await request(app).get('/api/contact/stats').set(headers)).status).toBe(403);
  });

  test('allows authorized admin requests and assigns respondedBy from authenticated admin', async () => {
    const app = createApp();
    const adminId = '507f1f77bcf86cd799439001';
    const headers = {
      Authorization: 'Bearer admin-token',
      'x-test-role': 'admin',
      'x-test-user-id': adminId,
    };

    expect((await request(app).get('/api/contact/submissions').set(headers)).status).toBe(200);
    expect((await request(app).get(`/api/contact/submissions/${submissionId}`).set(headers)).status).toBe(200);
    expect((await request(app).get('/api/contact/stats').set(headers)).status).toBe(200);

    const updateRes = await request(app)
      .put(`/api/contact/submissions/${submissionId}`)
      .set(headers)
      .send({
        status: 'resolved',
        response: 'Thanks for reaching out!',
        respondedBy: '507f1f77bcf86cd799439999',
      });

    expect(updateRes.status).toBe(200);
    expect(MockContactSubmission.findByIdAndUpdate).toHaveBeenCalledWith(
      submissionId,
      expect.objectContaining({
        status: 'resolved',
        response: 'Thanks for reaching out!',
        respondedBy: adminId,
        respondedAt: expect.any(Date),
      }),
      { new: true, runValidators: true }
    );

    expect((await request(app).delete(`/api/contact/submissions/${submissionId}`).set(headers)).status).toBe(200);
  });
});
