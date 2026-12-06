const express = require('express');
const request = require('supertest');
const { errorHandler } = require('../../src/middleware/errorHandler');
const auth = require('../../src/middleware/auth');
const AdminSettings = require('../../src/models/AdminSettings');

jest.spyOn(auth, 'verifyToken').mockImplementation((req, res, next) => {
  if (!req.headers.authorization) {
    return res.status(401).json({ success: false, error: { message: 'Authentication required' } });
  }
  const permissions = req.headers['x-test-permissions']
    ? String(req.headers['x-test-permissions']).split(',').map((p) => p.trim()).filter(Boolean)
    : [];
  req.user = {
    id: req.headers['x-test-user-id'] || '507f1f77bcf86cd799439011',
    role: req.headers['x-test-role'] || 'admin',
    permissions,
  };
  next();
});

jest.mock('../../src/models/User', () => ({}));
jest.mock('../../src/models/Project', () => ({}));
jest.mock('../../src/models/ProjectRequest', () => ({}));
jest.mock('../../src/models/Workshop', () => ({}));
jest.mock('../../src/models/Event', () => ({}));
jest.mock('../../src/models/News', () => ({}));
jest.mock('../../src/models/Equipment', () => ({}));
jest.mock('../../src/models/ContactSubmission', () => ({}));
jest.mock('../../src/models/NewsletterSubscription', () => ({}));
jest.mock('../../src/models/Notification', () => ({}));
jest.mock('../../src/models/NotificationSettings', () => ({}));

jest.mock('../../src/models/AdminSettings', () => {
  const actual = jest.requireActual('../../src/models/AdminSettings');
  return {
    DEFAULT_ADMIN_PANEL_SETTINGS: actual.DEFAULT_ADMIN_PANEL_SETTINGS,
    getOrCreateGlobalSettings: jest.fn(),
  };
});

const adminDashboardRouter = require('../../src/routes/adminDashboard');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/dashboard', adminDashboardRouter);
  app.use(errorHandler);
  return app;
}

describe('SEC-10: Admin panel settings authorization and persistence', () => {
  let persistedDoc;

  beforeEach(() => {
    jest.clearAllMocks();
    const defaults = AdminSettings.DEFAULT_ADMIN_PANEL_SETTINGS;
    persistedDoc = {
      key: 'global',
      security: { ...defaults.security },
      integrations: { ...defaults.integrations },
      system: { ...defaults.system },
      save: jest.fn().mockResolvedValue(undefined),
    };
    AdminSettings.getOrCreateGlobalSettings.mockResolvedValue(persistedDoc);
  });

  it('rejects unauthenticated requests to GET and PUT /panel-settings with 401', async () => {
    const app = createApp();
    expect((await request(app).get('/api/admin/dashboard/panel-settings')).status).toBe(401);
    expect((await request(app).put('/api/admin/dashboard/panel-settings').send({})).status).toBe(401);
  });

  it.each(['student', 'team_member', 'mentor', 'researcher'])(
    'rejects non-admin role %s on GET and PUT /panel-settings with 403',
    async (role) => {
      const app = createApp();
      const getRes = await request(app)
        .get('/api/admin/dashboard/panel-settings')
        .set('Authorization', 'Bearer token')
        .set('x-test-role', role);
      expect(getRes.status).toBe(403);

      const putRes = await request(app)
        .put('/api/admin/dashboard/panel-settings')
        .set('Authorization', 'Bearer token')
        .set('x-test-role', role)
        .send({ system: { maintenanceMode: true } });
      expect(putRes.status).toBe(403);
    }
  );

  it('allows admin to read and persist settings across requests while stripping unknown/secret fields', async () => {
    const app = createApp();

    const putRes = await request(app)
      .put('/api/admin/dashboard/panel-settings')
      .set('Authorization', 'Bearer token')
      .set('x-test-role', 'admin')
      .send({
        security: { sessionTimeout: 60, secretApiKey: 'should-not-persist' },
        system: { maintenanceMode: true, logLevel: 'warn' },
      });

    expect(putRes.status).toBe(200);
    expect(putRes.body.data.security.sessionTimeout).toBe(60);
    expect(putRes.body.data.security).not.toHaveProperty('secretApiKey');
    expect(putRes.body.data.system.maintenanceMode).toBe(true);
    expect(putRes.body.data.system.logLevel).toBe('warn');
    expect(persistedDoc.save).toHaveBeenCalledTimes(1);

    const getRes = await request(app)
      .get('/api/admin/dashboard/panel-settings')
      .set('Authorization', 'Bearer token')
      .set('x-test-role', 'admin');

    expect(getRes.status).toBe(200);
    expect(getRes.body.data.security.sessionTimeout).toBe(60);
    expect(getRes.body.data.system.maintenanceMode).toBe(true);
  });

  it('allows user with system:admin permission to manage panel settings', async () => {
    const res = await request(createApp())
      .get('/api/admin/dashboard/panel-settings')
      .set('Authorization', 'Bearer token')
      .set('x-test-role', 'team_member')
      .set('x-test-permissions', 'system:admin');

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveProperty('security');
    expect(res.body.data).toHaveProperty('integrations');
    expect(res.body.data).toHaveProperty('system');
  });

  it('validates ranges and enums on PUT /panel-settings', async () => {
    const res = await request(createApp())
      .put('/api/admin/dashboard/panel-settings')
      .set('Authorization', 'Bearer token')
      .set('x-test-role', 'admin')
      .send({
        security: { sessionTimeout: 1 },
        system: { logLevel: 'verbose' },
      });

    expect(res.status).toBe(400);
    expect(persistedDoc.save).not.toHaveBeenCalled();
  });
});
