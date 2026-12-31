const express = require('express');
const request = require('supertest');
const { errorHandler } = require('../../src/middleware/errorHandler');

const mockUserFindOne = jest.fn();
const mockUserFindById = jest.fn();
const mockUserFindOneAndUpdate = jest.fn();

jest.mock('../../src/models/User', () => ({
  findOne: mockUserFindOne,
  findById: mockUserFindById,
  findOneAndUpdate: mockUserFindOneAndUpdate,
}));

jest.mock('../../src/models/RoleApproval', () => ({
  findOne: jest.fn(async () => null),
}));

jest.mock('../../src/models/Project', () => ({
  find: jest.fn(() => ({
    select: jest.fn(() => ({
      lean: jest.fn().mockResolvedValue([]),
    })),
  })),
}));

jest.mock('../../src/config/redis', () => ({
  getRedisClient: () => null,
}));

jest.mock('../../src/middleware/auth', () => ({
  authRateLimit: (_req, _res, next) => next(),
  verifyToken: (_req, _res, next) => next(),
}));

const authRouter = require('../../src/routes/auth');

function buildAuthApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);
  app.use(errorHandler);
  return app;
}

function makeUserDoc(overrides = {}) {
  return {
    _id: '507f1f77bcf86cd799439011',
    email: 'personal.user@gmail.com',
    firstName: 'Personal',
    lastName: 'User',
    role: 'student',
    isActive: true,
    emailVerified: true,
    permissions: [],
    subroles: [],
    lastLogin: new Date(),
    comparePassword: jest.fn(async (pw) => pw === 'Correct@123'),
    updateLastLogin: jest.fn(async () => {}),
    generateAuthToken: jest.fn(() => 'mock-access-token'),
    generateRefreshToken: jest.fn(() => 'mock-refresh-token'),
    ...overrides,
  };
}

describe('Production authentication after migration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('allows login for active user with personal Gmail account', async () => {
    const userDoc = makeUserDoc({ isActive: true });
    mockUserFindOne.mockReturnValue({
      select: jest.fn().mockResolvedValue(userDoc),
    });

    const res = await request(buildAuthApp())
      .post('/api/auth/login')
      .send({ email: 'personal.user@gmail.com', password: 'Correct@123' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.tokens.accessToken).toBe('mock-access-token');
  });

  test('allows login for legacy user whose isActive field is undefined or null', async () => {
    for (const legacyValue of [undefined, null]) {
      const userDoc = makeUserDoc({ isActive: legacyValue });
      mockUserFindOne.mockReturnValue({
        select: jest.fn().mockResolvedValue(userDoc),
      });

      const res = await request(buildAuthApp())
        .post('/api/auth/login')
        .send({ email: 'personal.user@gmail.com', password: 'Correct@123' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    }
  });

  test('rejects login with 403 when user.isActive is explicitly false', async () => {
    const userDoc = makeUserDoc({ isActive: false });
    mockUserFindOne.mockReturnValue({
      select: jest.fn().mockResolvedValue(userDoc),
    });

    const res = await request(buildAuthApp())
      .post('/api/auth/login')
      .send({ email: 'personal.user@gmail.com', password: 'Correct@123' });

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    const errMsg = res.body.error?.message || res.body.message || '';
    expect(errMsg).toMatch(/deactivated/i);
  });

  test('rejects wrong password with 401', async () => {
    const userDoc = makeUserDoc({ isActive: true });
    mockUserFindOne.mockReturnValue({
      select: jest.fn().mockResolvedValue(userDoc),
    });

    const res = await request(buildAuthApp())
      .post('/api/auth/login')
      .send({ email: 'personal.user@gmail.com', password: 'WrongPassword1!' });

    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  test('rejects unknown email with 401', async () => {
    mockUserFindOne.mockReturnValue({
      select: jest.fn().mockResolvedValue(null),
    });

    const res = await request(buildAuthApp())
      .post('/api/auth/login')
      .send({ email: 'unknown@gmail.com', password: 'Correct@123' });

    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });
});

describe('Email service production URLs and Brevo error handling', () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  afterEach(() => {
    process.env = { ...originalEnv };
    global.fetch = originalFetch;
  });

  test('uses https://newtonbotics.in fallback in production when FRONTEND_URL/APP_BASE_URL are unset', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.FRONTEND_URL;
    delete process.env.APP_BASE_URL;
    process.env.BREVO_API_KEY = 'test-brevo-key';

    let capturedBody;
    global.fetch = jest.fn(async (_url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return {
        ok: true,
        status: 201,
        json: async () => ({ messageId: 'msg-123' }),
      };
    });

    const { sendPasswordResetEmail } = require('../../src/services/emailService');
    const result = await sendPasswordResetEmail({
      email: 'member@gmail.com',
      token: 'abc123',
    });

    expect(result.sent).toBe(true);
    expect(capturedBody.htmlContent).toContain('https://newtonbotics.in/reset-password?token=abc123');
    expect(capturedBody.htmlContent).not.toContain('localhost');
    expect(capturedBody.htmlContent).not.toContain('vercel.app');
  });

  test('propagates EMAIL_SEND_FAILED when Brevo returns HTTP 500', async () => {
    process.env.BREVO_API_KEY = 'test-brevo-key';
    global.fetch = jest.fn(async () => ({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      json: async () => ({ message: 'Brevo outage' }),
    }));

    const { sendEmail } = require('../../src/services/emailService');
    await expect(
      sendEmail({ to: 'member@gmail.com', subject: 'Test', text: 'Hello' })
    ).rejects.toMatchObject({
      code: 'EMAIL_SEND_FAILED',
      deliveryOutcome: 'uncertain',
    });
  });
});
