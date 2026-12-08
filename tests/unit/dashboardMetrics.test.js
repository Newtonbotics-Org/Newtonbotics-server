const express = require('express');
const request = require('supertest');
const { errorHandler } = require('../../src/middleware/errorHandler');
const auth = require('../../src/middleware/auth');

const User = require('../../src/models/User');
const Project = require('../../src/models/Project');
const ProjectRequest = require('../../src/models/ProjectRequest');
const Workshop = require('../../src/models/Workshop');
const Event = require('../../src/models/Event');
const News = require('../../src/models/News');
const Equipment = require('../../src/models/Equipment');
const ContactSubmission = require('../../src/models/ContactSubmission');
const NewsletterSubscription = require('../../src/models/NewsletterSubscription');
const Notification = require('../../src/models/Notification');

jest.spyOn(auth, 'verifyToken').mockImplementation((req, res, next) => {
  if (!req.headers.authorization) {
    return res.status(401).json({ success: false });
  }
  const permissions = req.headers['x-test-permissions']
    ? String(req.headers['x-test-permissions']).split(',').map((p) => p.trim()).filter(Boolean)
    : [];
  req.user = {
    id: '507f1f77bcf86cd799439011',
    role: req.headers['x-test-role'] || 'admin',
    permissions,
  };
  next();
});

jest.mock('../../src/models/User', () => ({ countDocuments: jest.fn(), aggregate: jest.fn() }));
jest.mock('../../src/models/Project', () => ({ countDocuments: jest.fn(), aggregate: jest.fn() }));
jest.mock('../../src/models/ProjectRequest', () => ({ countDocuments: jest.fn(), aggregate: jest.fn() }));
jest.mock('../../src/models/Workshop', () => ({ countDocuments: jest.fn(), aggregate: jest.fn() }));
jest.mock('../../src/models/Event', () => ({ countDocuments: jest.fn(), aggregate: jest.fn() }));
jest.mock('../../src/models/News', () => ({ countDocuments: jest.fn() }));
jest.mock('../../src/models/Equipment', () => ({ countDocuments: jest.fn(), aggregate: jest.fn(), find: jest.fn() }));
jest.mock('../../src/models/EquipmentCategory', () => ({ countDocuments: jest.fn(async () => 0) }));
jest.mock('../../src/models/ComponentRequest', () => ({ countDocuments: jest.fn(async () => 0), find: jest.fn() }));
jest.mock('../../src/models/FabricationOrder', () => ({ countDocuments: jest.fn(async () => 0), find: jest.fn() }));
jest.mock('../../src/models/ContactSubmission', () => ({ countDocuments: jest.fn() }));
jest.mock('../../src/models/NewsletterSubscription', () => ({ countDocuments: jest.fn() }));
jest.mock('../../src/models/Notification', () => ({ countDocuments: jest.fn(), aggregate: jest.fn() }));
jest.mock('../../src/models/NotificationSettings', () => ({}));
jest.mock('../../src/models/AdminSettings', () => ({
  DEFAULT_ADMIN_PANEL_SETTINGS: { security: {}, integrations: {}, system: {} },
}));

const adminDashboardRouter = require('../../src/routes/adminDashboard');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/dashboard', adminDashboardRouter);
  app.use(errorHandler);
  return app;
}

describe('BUG-05: Admin dashboard metrics accuracy and empty-dataset handling', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    User.countDocuments.mockResolvedValue(0);
    Project.countDocuments.mockResolvedValue(0);
    ProjectRequest.countDocuments.mockResolvedValue(0);
    Workshop.countDocuments.mockResolvedValue(0);
    Event.countDocuments.mockResolvedValue(0);
    News.countDocuments.mockResolvedValue(0);
    Equipment.countDocuments.mockResolvedValue(0);
    ContactSubmission.countDocuments.mockResolvedValue(0);
    NewsletterSubscription.countDocuments.mockResolvedValue(0);
    Notification.countDocuments.mockResolvedValue(0);

    User.aggregate.mockResolvedValue([]);
    Project.aggregate.mockResolvedValue([]);
    ProjectRequest.aggregate.mockResolvedValue([]);
    Workshop.aggregate.mockResolvedValue([]);
    Event.aggregate.mockResolvedValue([]);
    Equipment.aggregate.mockResolvedValue([]);
    Notification.aggregate.mockResolvedValue([]);
  });

  it('requires authentication and admin role (or system:admin permission)', async () => {
    const app = createApp();
    expect((await request(app).get('/api/admin/dashboard/summary')).status).toBe(401);
    expect(
      (
        await request(app)
          .get('/api/admin/dashboard/summary')
          .set('Authorization', 'Bearer token')
          .set('x-test-role', 'team_member')
      ).status
    ).toBe(403);

    const sysAdminRes = await request(app)
      .get('/api/admin/dashboard/summary')
      .set('Authorization', 'Bearer token')
      .set('x-test-role', 'team_member')
      .set('x-test-permissions', 'system:admin');
    expect(sysAdminRes.status).toBe(200);
  });

  it('rejects invalid period values with 400', async () => {
    const res = await request(createApp())
      .get('/api/admin/dashboard/summary?period=999d')
      .set('Authorization', 'Bearer token')
      .set('x-test-role', 'admin');
    expect(res.status).toBe(400);
  });

  it('queries ongoing projects, non-cancelled upcoming events, non-deleted requests, and categoryId equipment utilization', async () => {
    Project.countDocuments
      .mockResolvedValueOnce(10)
      .mockResolvedValueOnce(4)
      .mockResolvedValueOnce(2);
    Event.countDocuments
      .mockResolvedValueOnce(8)
      .mockResolvedValueOnce(3)
      .mockResolvedValueOnce(1);
    ProjectRequest.countDocuments
      .mockResolvedValueOnce(7)
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(1);
    Equipment.aggregate
      .mockResolvedValueOnce([{ _id: 'available', count: 5 }])
      .mockResolvedValueOnce([{ _id: 'Sensors', count: 5, available: 4 }]);

    const res = await request(createApp())
      .get('/api/admin/dashboard/summary?period=7d&includeCharts=true')
      .set('Authorization', 'Bearer token')
      .set('x-test-role', 'admin');

    expect(res.status).toBe(200);
    expect(res.body.data.overview.activeProjects).toBe(4);
    expect(res.body.data.overview.upcomingEvents).toBe(3);
    expect(res.body.data.overview.pendingRequests).toBe(2);
    expect(res.body.data.charts.equipmentUtilization).toEqual([{ _id: 'Sensors', count: 5, available: 4 }]);

    expect(Project.countDocuments).toHaveBeenCalledWith({ status: 'ongoing' });
    expect(Event.countDocuments).toHaveBeenCalledWith({
      startDate: { $gte: expect.any(Date) },
      status: { $ne: 'cancelled' },
    });
    expect(ProjectRequest.countDocuments).toHaveBeenCalledWith({
      status: 'pending',
      isDeleted: { $ne: true },
    });

    const equipmentPipeline = Equipment.aggregate.mock.calls[1][0];
    expect(equipmentPipeline[0]).toEqual({
      $lookup: {
        from: 'equipmentcategories',
        localField: 'categoryId',
        foreignField: '_id',
        as: 'categoryDoc',
      },
    });
  });

  it('handles empty collections cleanly with zero counts', async () => {
    const res = await request(createApp())
      .get('/api/admin/dashboard/summary?period=all&includeCharts=false')
      .set('Authorization', 'Bearer token')
      .set('x-test-role', 'admin');

    expect(res.status).toBe(200);
    expect(res.body.data.overview.totalUsers).toBe(0);
    expect(res.body.data.overview.activeProjects).toBe(0);
    expect(res.body.data.charts).toBeUndefined();
  });
});
