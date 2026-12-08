const express = require('express');
const request = require('supertest');
const { hasAdminPagePermission, hasFullAdminAccess } = require('../../src/config/adminPermissions');

jest.mock('../../src/middleware/auth', () => {
  const actual = jest.requireActual('../../src/middleware/auth');
  return {
    ...actual,
    verifyToken: (req, res, next) => {
      if (!req.headers.authorization) {
        return res.status(401).json({ success: false, message: 'Access token required' });
      }
      const role = req.headers['x-test-role'] || 'team_member';
      const subroles = String(req.headers['x-test-subroles'] || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const permissions = role === 'admin' ? ['system:admin'] : [];
      req.user = { id: '507f1f77bcf86cd799439011', _id: '507f1f77bcf86cd799439011', role, subroles, permissions };
      next();
    },
  };
});

jest.mock('../../src/models/User', () => ({ countDocuments: jest.fn(async () => 5), aggregate: jest.fn(async () => []), find: jest.fn(() => ({ sort: () => ({ limit: () => ({ select: () => [] }) }) })) }));
jest.mock('../../src/models/Project', () => {
  const chain = {
    sort: () => chain,
    limit: () => chain,
    populate: () => chain,
    select: () => chain,
    lean: async () => [{ _id: 'p1', title: 'Rover', status: 'ongoing', teamLeaderId: { firstName: 'Ada', lastName: 'Lovelace' }, teamMembers: ['u1'], updatedAt: new Date() }],
  };
  return { countDocuments: jest.fn(async () => 2), aggregate: jest.fn(async () => []), find: jest.fn(() => chain) };
});
jest.mock('../../src/models/ProjectRequest', () => ({ countDocuments: jest.fn(async () => 1), aggregate: jest.fn(async () => []) }));
jest.mock('../../src/models/Workshop', () => ({ countDocuments: jest.fn(async () => 1), aggregate: jest.fn(async () => []) }));
jest.mock('../../src/models/Event', () => ({ countDocuments: jest.fn(async () => 3), aggregate: jest.fn(async () => []) }));
jest.mock('../../src/models/News', () => ({ countDocuments: jest.fn(async () => 4) }));
jest.mock('../../src/models/NewsCategory', () => ({ create: jest.fn(async (doc) => ({ _id: 'nc1', ...doc })) }));
jest.mock('../../src/models/Media', () => ({}));
jest.mock('../../src/models/MediaCategory', () => ({ create: jest.fn(async (doc) => ({ _id: 'mc1', ...doc })) }));
jest.mock('../../src/models/MediaCollection', () => ({}));
jest.mock('../../src/models/Equipment', () => {
  const chain = {
    sort: () => chain,
    limit: () => chain,
    select: () => chain,
    lean: async () => [],
  };
  return { countDocuments: jest.fn(async () => 10), aggregate: jest.fn(async () => [{ _id: null, availableStock: 25 }]), find: jest.fn(() => chain) };
});
jest.mock('../../src/models/EquipmentCategory', () => ({ countDocuments: jest.fn(async () => 3) }));
jest.mock('../../src/models/ComponentRequest', () => {
  const chain = {
    sort: () => chain,
    limit: () => chain,
    select: () => chain,
    lean: async () => [],
  };
  return { countDocuments: jest.fn(async () => 2), find: jest.fn(() => chain) };
});
jest.mock('../../src/models/FabricationOrder', () => {
  const chain = {
    sort: () => chain,
    limit: () => chain,
    select: () => chain,
    lean: async () => [{ _id: 'o1', orderReference: 'FAB-2026-0001', customerName: 'Test', serviceType: 'doom_special', quotedAmount: 499, quantity: 1, status: 'Pending Review', createdAt: new Date() }],
  };
  return { countDocuments: jest.fn(async () => 1), find: jest.fn(() => chain) };
});
jest.mock('../../src/models/ContactSubmission', () => {
  const chain = {
    sort: () => chain,
    skip: () => chain,
    limit: () => chain,
    populate: () => chain,
    lean: async () => [],
    exec: async () => [],
    then: (resolve) => Promise.resolve([]).then(resolve),
  };
  return {
    countDocuments: jest.fn(async () => 1),
    find: jest.fn(() => chain),
  };
});
jest.mock('../../src/models/NewsletterSubscription', () => {
  const chain = {
    sort: () => chain,
    skip: () => chain,
    limit: () => chain,
    lean: async () => [],
    exec: async () => [],
    then: (resolve) => Promise.resolve([]).then(resolve),
  };
  return {
    countDocuments: jest.fn(async () => 7),
    getUserNotifications: jest.fn(async () => []),
    getUnreadCount: jest.fn(async () => 0),
    find: jest.fn(() => chain),
  };
});
jest.mock('../../src/models/Notification', () => {
  const chain = {
    sort: () => chain,
    skip: () => chain,
    limit: () => chain,
    lean: async () => [],
    exec: async () => [],
    then: (resolve) => Promise.resolve([]).then(resolve),
  };
  return {
    countDocuments: jest.fn(async () => 0),
    getUserNotifications: jest.fn(async () => []),
    getUnreadCount: jest.fn(async () => 0),
    getNotificationStats: jest.fn(async () => ({ total: 0, unread: 0 })),
    find: jest.fn(() => chain),
  };
});
jest.mock('../../src/models/NotificationSettings', () => ({}));
jest.mock('../../src/models/AdminSettings', () => ({ DEFAULT_ADMIN_PANEL_SETTINGS: { security: {}, integrations: {}, system: {} } }));

const adminDashboardRouter = require('../../src/routes/adminDashboard');
const newsletterRouter = require('../../src/routes/newsletter');
const contactRouter = require('../../src/routes/contact');
const mediaRouter = require('../../src/routes/media');
const newsRouter = require('../../src/routes/news');
const { errorHandler } = require('../../src/middleware/errorHandler');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/dashboard', adminDashboardRouter);
  app.use('/api/newsletter', newsletterRouter);
  app.use('/api/contact', contactRouter);
  app.use('/api/media', mediaRouter);
  app.use('/api/news', newsRouter);
  app.use(errorHandler);
  return app;
}

describe('Admin Role-Based Page & API Authorization Matrix', () => {
  const roles = [
    { name: 'Admin', role: 'admin', subroles: '' },
    { name: 'Lab President', role: 'team_member', subroles: 'lab_president' },
    { name: 'Lab Vice President', role: 'team_member', subroles: 'lab_vice_president' },
    { name: 'Event Manager', role: 'team_member', subroles: 'event_manager' },
    { name: 'Project Manager', role: 'team_member', subroles: 'project_manager' },
    { name: 'Finance Manager', role: 'team_member', subroles: 'finance_manager' },
    { name: 'Social Media Manager', role: 'team_member', subroles: 'social_media_manager' },
    { name: 'Inventory Manager', role: 'team_member', subroles: 'inventory_manager' },
    { name: 'Inventory Management Alias', role: 'team_member', subroles: 'inventory_management' },
  ];

  test('centralised backend permission matrix matches all 8 roles + inventory_management alias', () => {
    for (const r of roles) {
      const u = { role: r.role, subroles: r.subroles ? [r.subroles] : [] };
      expect(hasAdminPagePermission(u, 'dashboard')).toBe(true);
    }
    expect(hasFullAdminAccess({ role: 'team_member', subroles: ['lab_president'] })).toBe(true);
    expect(hasFullAdminAccess({ role: 'team_member', subroles: ['lab_vice_president'] })).toBe(true);
    expect(hasFullAdminAccess({ role: 'team_member', subroles: ['event_manager'] })).toBe(false);
    expect(hasAdminPagePermission({ role: 'team_member', subroles: ['event_manager'] }, 'achievements')).toBe(true);
    expect(hasAdminPagePermission({ role: 'team_member', subroles: ['event_manager'] }, 'orders')).toBe(false);
    expect(hasAdminPagePermission({ role: 'team_member', subroles: ['project_manager'] }, 'project_requests')).toBe(true);
    expect(hasAdminPagePermission({ role: 'team_member', subroles: ['project_manager'] }, 'inventory')).toBe(false);
    expect(hasAdminPagePermission({ role: 'team_member', subroles: ['project_manager'] }, 'project_inventory')).toBe(true);
    expect(hasAdminPagePermission({ role: 'team_member', subroles: ['finance_manager'] }, 'orders')).toBe(true);
    expect(hasAdminPagePermission({ role: 'team_member', subroles: ['finance_manager'] }, 'news')).toBe(false);
    expect(hasAdminPagePermission({ role: 'team_member', subroles: ['social_media_manager'] }, 'news')).toBe(true);
    expect(hasAdminPagePermission({ role: 'team_member', subroles: ['social_media_manager'] }, 'newsletter')).toBe(false);
    expect(hasAdminPagePermission({ role: 'team_member', subroles: ['social_media_manager'] }, 'inventory')).toBe(false);
    expect(hasAdminPagePermission({ role: 'team_member', subroles: ['inventory_manager'] }, 'inventory')).toBe(true);
    expect(hasAdminPagePermission({ role: 'team_member', subroles: ['inventory_management'] }, 'inventory')).toBe(true);
    expect(hasAdminPagePermission({ role: 'team_member', subroles: ['inventory_management'] }, 'project_inventory')).toBe(true);
    expect(hasAdminPagePermission({ role: 'team_member', subroles: ['inventory_management'] }, 'events')).toBe(true);
    expect(hasAdminPagePermission({ role: 'team_member', subroles: ['inventory_management'] }, 'orders')).toBe(false);
    expect(hasAdminPagePermission({ role: 'team_member', subroles: ['unknown_role'] }, 'dashboard')).toBe(false);
  });

  test('dashboard notifications & summary enforce unauthenticated 401, unknown role 403, and role-scoped metrics', async () => {
    const app = createApp();

    const unauth = await request(app).get('/api/admin/dashboard/summary');
    expect(unauth.status).toBe(401);

    const denied = await request(app)
      .get('/api/admin/dashboard/summary')
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'team_member')
      .set('x-test-subroles', 'unknown_role');
    expect(denied.status).toBe(403);

    // Full-admin roles (admin, lab_president, lab_vice_president) all receive full dashboard summary
    for (const fullAdmin of [
      { role: 'admin', subroles: '' },
      { role: 'team_member', subroles: 'lab_president' },
      { role: 'team_member', subroles: 'lab_vice_president' },
    ]) {
      const fullRes = await request(app)
        .get('/api/admin/dashboard/summary?includeCharts=false')
        .set('Authorization', 'Bearer tok')
        .set('x-test-role', fullAdmin.role)
        .set('x-test-subroles', fullAdmin.subroles);
      expect(fullRes.status).toBe(200);
      expect(fullRes.body.data.permissions.users).toBe(true);
      expect(fullRes.body.data.permissions.orders).toBe(true);
      expect(fullRes.body.data.permissions.inventory).toBe(true);
      expect(fullRes.body.data.overview.totalUsers).toBeDefined();
    }

    // Finance Manager sees inventory & orders, NOT users, projects, events, or news
    const finRes = await request(app)
      .get('/api/admin/dashboard/summary?includeCharts=false')
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'team_member')
      .set('x-test-subroles', 'finance_manager');
    expect(finRes.status).toBe(200);
    expect(finRes.body.data.permissions.orders).toBe(true);
    expect(finRes.body.data.permissions.inventory).toBe(true);
    expect(finRes.body.data.permissions.users).toBe(false);
    expect(finRes.body.data.overview.totalUsers).toBeUndefined();
    expect(finRes.body.data.overview.pendingOrders).toBeDefined();
    expect(finRes.body.data.ordersOverview).toBeDefined();
    expect(finRes.body.data.projectsOverview).toBeUndefined();

    // Social Media Manager sees news, events, contact, NOT orders or inventory
    const smRes = await request(app)
      .get('/api/admin/dashboard/summary?includeCharts=false')
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'team_member')
      .set('x-test-subroles', 'social_media_manager');
    expect(smRes.status).toBe(200);
    expect(smRes.body.data.permissions.news).toBe(true);
    expect(smRes.body.data.permissions.orders).toBe(false);
    expect(smRes.body.data.overview.pendingOrders).toBeUndefined();
    expect(smRes.body.data.overview.totalNews).toBe(4);
    expect(smRes.body.data.inventoryOverview).toBeUndefined();
  });

  test('newsletter, contact, media, and news write endpoints enforce exact role permissions', async () => {
    const app = createApp();
    const mediaAndNewsAllowed = new Set(['Admin', 'Lab President', 'Lab Vice President', 'Social Media Manager']);

    for (const r of roles) {
      const expected = mediaAndNewsAllowed.has(r.name) ? 200 : 403;
      const expectedCreate = mediaAndNewsAllowed.has(r.name) ? 201 : 403;

      const nlRes = await request(app)
        .get('/api/newsletter/admin/subscriptions')
        .set('Authorization', 'Bearer tok')
        .set('x-test-role', r.role)
        .set('x-test-subroles', r.subroles);
      expect(nlRes.status).toBe(expected);

      const ctRes = await request(app)
        .get('/api/contact/submissions')
        .set('Authorization', 'Bearer tok')
        .set('x-test-role', r.role)
        .set('x-test-subroles', r.subroles);
      expect(ctRes.status).toBe(expected);

      const mediaCatRes = await request(app)
        .post('/api/media/categories')
        .set('Authorization', 'Bearer tok')
        .set('x-test-role', r.role)
        .set('x-test-subroles', r.subroles)
        .send({ name: 'Competitions' });
      expect(mediaCatRes.status).toBe(expectedCreate);

      const newsCatRes = await request(app)
        .post('/api/news/categories')
        .set('Authorization', 'Bearer tok')
        .set('x-test-role', r.role)
        .set('x-test-subroles', r.subroles)
        .send({ name: 'Announcements' });
      expect(newsCatRes.status).toBe(expectedCreate);
    }
  });
});
