const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { errorHandler } = require('../../src/middleware/errorHandler');
const {
  hasAdminPagePermission,
  hasFullAdminAccess,
  filterPublicSubroles,
  isHiddenSubrole,
} = require('../../src/config/adminPermissions');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-fabrication';

const mockUsers = new Map([
  [
    '507f1f77bcf86cd799439001',
    {
      _id: '507f1f77bcf86cd799439001',
      email: 'fab@gmail.com',
      firstName: 'Fab',
      lastName: 'Manager',
      role: 'team_member',
      subroles: ['fabrication_manager'],
      permissions: [],
      isActive: true,
    },
  ],
  [
    '507f1f77bcf86cd799439002',
    {
      _id: '507f1f77bcf86cd799439002',
      email: 'admin@gmail.com',
      firstName: 'Admin',
      lastName: 'User',
      role: 'admin',
      subroles: [],
      permissions: ['system:admin'],
      isActive: true,
    },
  ],
]);

jest.mock('../../src/models/User', () => ({
  findById: jest.fn((id) => ({
    select: jest.fn().mockResolvedValue(mockUsers.get(String(id)) || null),
  })),
}));

jest.mock('../../src/models/Subrole', () => ({
  find: jest.fn(() => ({
    select: jest.fn().mockResolvedValue([]),
  })),
  getActiveSubroles: jest.fn(async ({ includeHidden = false } = {}) => {
    const all = [
      { name: 'event_manager', displayName: 'Event Manager', isHidden: false },
      { name: 'fabrication_manager', displayName: 'Fabrication Manager', isHidden: true },
    ];
    return includeHidden ? all : all.filter((s) => !s.isHidden);
  }),
}));

jest.mock('../../src/models/FabricationOrder', () => ({
  find: jest.fn(() => {
    const rows = [
      {
        _id: 'order-1',
        orderReference: 'NB-3DP-001',
        serviceType: '3d_printing',
        status: 'pending',
        customerName: 'Student',
      },
    ];
    const query = {
      sort: jest.fn(() => query),
      limit: jest.fn(() => query),
      skip: jest.fn(() => query),
      lean: jest.fn().mockResolvedValue(rows),
    };
    return query;
  }),
  countDocuments: jest.fn().mockResolvedValue(1),
  aggregate: jest.fn().mockResolvedValue([]),
}));

jest.mock('../../src/models/PrintingColour', () => ({
  find: jest.fn(() => ({
    sort: jest.fn(() => ({
      lean: jest.fn().mockResolvedValue([]),
    })),
  })),
}));

jest.mock('../../src/models/AdminSettings', () => ({
  findOne: jest.fn().mockResolvedValue(null),
}));

const fabricationRouter = require('../../src/routes/fabricationOrders');
const subrolesRouter = require('../../src/routes/subroles');
const userRouter = require('../../src/routes/users');

function makeToken(userId) {
  return jwt.sign({ sub: userId, type: 'access' }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/fabrication-orders', fabricationRouter);
  app.use('/api/subroles', subrolesRouter);
  app.use('/api/users', userRouter);
  app.use(errorHandler);
  return app;
}

describe('Hidden fabrication_manager subrole RBAC & visibility', () => {
  test('grants only orders permission without dashboard or full admin privileges', () => {
    const fabUser = { role: 'team_member', subroles: ['fabrication_manager'] };

    expect(hasFullAdminAccess(fabUser)).toBe(false);
    expect(hasAdminPagePermission(fabUser, 'orders')).toBe(true);

    for (const deniedPage of ['dashboard', 'users', 'subroles', 'settings', 'budget', 'inventory', 'projects', 'project_requests', 'env_vault']) {
      expect(hasAdminPagePermission(fabUser, deniedPage)).toBe(false);
    }
  });

  test('isHiddenSubrole and filterPublicSubroles hide fabrication_manager from public listings', () => {
    expect(isHiddenSubrole('fabrication_manager')).toBe(true);
    expect(isHiddenSubrole('event_manager')).toBe(false);
    expect(filterPublicSubroles(['fabrication_manager'])).toEqual([]);
    expect(filterPublicSubroles(['fabrication_manager', 'project_manager'])).toEqual(['project_manager']);
  });

  test('allows fabrication_manager to access admin fabrication orders API', async () => {
    const app = buildApp();
    const fabToken = makeToken('507f1f77bcf86cd799439001');

    const res = await request(app)
      .get('/api/fabrication-orders/admin')
      .set('Authorization', `Bearer ${fabToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  test('blocks fabrication_manager from user management and subrole management endpoints', async () => {
    const app = buildApp();
    const fabToken = makeToken('507f1f77bcf86cd799439001');

    const usersRes = await request(app)
      .get('/api/users')
      .set('Authorization', `Bearer ${fabToken}`);
    expect(usersRes.status).toBe(403);

    const subrolesAdminRes = await request(app)
      .get('/api/subroles')
      .set('Authorization', `Bearer ${fabToken}`);
    expect(subrolesAdminRes.status).toBe(403);

    const assignRes = await request(app)
      .put('/api/users/507f1f77bcf86cd799439001')
      .set('Authorization', `Bearer ${fabToken}`)
      .send({ subroles: ['lab_president'] });
    expect(assignRes.status).toBe(403);
  });

  test('blocks fabrication_manager from financial, payment-config, refund, and delete endpoints with 403', async () => {
    const app = buildApp();
    const fabToken = makeToken('507f1f77bcf86cd799439001');
    const orderId = '507f1f77bcf86cd799439099';

    const paymentConfigRes = await request(app)
      .put('/api/fabrication-orders/admin/payment-config')
      .set('Authorization', `Bearer ${fabToken}`)
      .send({ paymentInstructions: 'Hacked' });
    expect(paymentConfigRes.status).toBe(403);

    const confirmPaymentRes = await request(app)
      .post(`/api/fabrication-orders/admin/${orderId}/confirm-payment`)
      .set('Authorization', `Bearer ${fabToken}`)
      .send({ amount: 499 });
    expect(confirmPaymentRes.status).toBe(403);

    const refundRes = await request(app)
      .post(`/api/fabrication-orders/admin/${orderId}/refund`)
      .set('Authorization', `Bearer ${fabToken}`)
      .send({ amount: 100, reason: 'Unauthorized refund' });
    expect(refundRes.status).toBe(403);

    const deleteRes = await request(app)
      .delete(`/api/fabrication-orders/admin/${orderId}`)
      .set('Authorization', `Bearer ${fabToken}`)
      .send({ reason: 'Unauthorized delete' });
    expect(deleteRes.status).toBe(403);
  });

  test('revoking fabrication_manager in DB immediately blocks subsequent API calls with 403', async () => {
    const app = buildApp();
    const fabToken = makeToken('507f1f77bcf86cd799439001');
    const originalUser = mockUsers.get('507f1f77bcf86cd799439001');
    mockUsers.set('507f1f77bcf86cd799439001', { ...originalUser, subroles: [] });

    try {
      const res = await request(app)
        .get('/api/fabrication-orders/admin')
        .set('Authorization', `Bearer ${fabToken}`);
      expect(res.status).toBe(403);
    } finally {
      mockUsers.set('507f1f77bcf86cd799439001', originalUser);
    }
  });

  test('GET /api/subroles/active exposes fabrication_manager only to authorized admins', async () => {
    const app = buildApp();
    const fabToken = makeToken('507f1f77bcf86cd799439001');
    const adminToken = makeToken('507f1f77bcf86cd799439002');

    const nonAdminRes = await request(app)
      .get('/api/subroles/active')
      .set('Authorization', `Bearer ${fabToken}`);
    expect(nonAdminRes.status).toBe(200);
    expect(nonAdminRes.body.data.subroles.map((s) => s.name)).not.toContain('fabrication_manager');

    const adminRes = await request(app)
      .get('/api/subroles/active')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.data.subroles.map((s) => s.name)).toContain('fabrication_manager');
  });
});
