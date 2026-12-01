const express = require('express');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { errorHandler } = require('../../src/middleware/errorHandler');

const mockRedisStore = new Map();
const mockRedisClient = {
  get: jest.fn(async (key) => (mockRedisStore.has(key) ? mockRedisStore.get(key) : null)),
  setEx: jest.fn(async (key, _ttl, val) => {
    mockRedisStore.set(key, String(val));
  }),
  del: jest.fn(async (key) => {
    mockRedisStore.delete(key);
  }),
  incr: jest.fn(async (key) => {
    const next = Number(mockRedisStore.get(key) || 0) + 1;
    mockRedisStore.set(key, String(next));
    return next;
  }),
  expire: jest.fn(async () => 1),
};

jest.mock('../../src/config/redis', () => ({
  getRedisClient: () => mockRedisClient,
}));

jest.mock('../../src/middleware/auth', () => ({
  verifyToken: (req, res, next) => {
    if (!req.headers.authorization) {
      return res.status(401).json({ success: false, message: 'Access token required' });
    }
    req.user = {
      id: req.headers['x-test-user-id'] || '507f1f77bcf86cd799439011',
      role: req.headers['x-test-role'] || 'admin',
      email: req.headers['x-test-email'] || 'monu2feb2004@gmail.com',
    };
    next();
  },
  requireAdmin: (req, res, next) =>
    req.user?.role === 'admin'
      ? next()
      : res.status(403).json({ success: false, message: 'Admin access required' }),
}));

const mockUserFindById = jest.fn();
const mockUserUpdateOne = jest.fn();
jest.mock('../../src/models/User', () => ({
  findById: mockUserFindById,
  updateOne: mockUserUpdateOne,
}));
jest.mock('../../src/models/EnvVault', () => ({}));
jest.mock('../../src/data/envVaultSeed', () => ({ ENV_VAULT_SEED: [] }));

const mockSendEnvVaultOtpEmail = jest.fn();
jest.mock('../../src/services/emailService', () => ({
  sendEnvVaultOtpEmail: mockSendEnvVaultOtpEmail,
}));

jest.mock('../../src/utils/logger', () => ({
  logAuth: jest.fn(),
  logError: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const envVaultRouter = require('../../src/routes/envVault');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/env-vault', envVaultRouter);
  app.use(errorHandler);
  return app;
}

function makeSelectQuery(user) {
  return {
    select: jest.fn().mockResolvedValue(user),
  };
}

describe('EnvVault OTP security (Redis & non-Redis)', () => {
  const superAdminEmail = 'monu2feb2004@gmail.com';
  const originalJwtSecret = process.env.JWT_SECRET;
  const originalRedisEnabled = process.env.REDIS_ENABLED;

  beforeAll(() => {
    process.env.JWT_SECRET = 'test-env-vault-jwt-secret';
  });

  afterAll(() => {
    process.env.JWT_SECRET = originalJwtSecret;
    process.env.REDIS_ENABLED = originalRedisEnabled;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockRedisStore.clear();
    process.env.REDIS_ENABLED = 'false';
  });

  test('enforces verifyToken, requireAdmin, and requireSuperAdmin on OTP endpoints', async () => {
    const app = createApp();

    // Unauthenticated
    expect((await request(app).post('/api/env-vault/request-otp')).status).toBe(401);
    expect((await request(app).post('/api/env-vault/verify-otp').send({ otp: '123456' })).status).toBe(401);

    // Non-admin
    expect(
      (
        await request(app)
          .post('/api/env-vault/request-otp')
          .set('Authorization', 'Bearer token')
          .set('x-test-role', 'team_member')
      ).status
    ).toBe(403);

    // Admin but not super-admin
    expect(
      (
        await request(app)
          .post('/api/env-vault/request-otp')
          .set('Authorization', 'Bearer token')
          .set('x-test-role', 'admin')
          .set('x-test-email', 'other-admin@example.com')
      ).status
    ).toBe(403);
    expect(
      (
        await request(app)
          .post('/api/env-vault/verify-otp')
          .set('Authorization', 'Bearer token')
          .set('x-test-role', 'admin')
          .set('x-test-email', 'other-admin@example.com')
          .send({ otp: '123456' })
      ).status
    ).toBe(403);
  });

  test('non-Redis request-otp stores hash server-side without exposing otpToken or otpHash and enforces rate limit', async () => {
    const app = createApp();
    const user = {
      _id: '507f1f77bcf86cd799439011',
      email: superAdminEmail,
      isActive: true,
      envVaultOtp: { requestCount: 0, requestWindowStart: null },
    };

    mockUserFindById.mockImplementation(() => makeSelectQuery(user));
    mockUserUpdateOne.mockImplementation(async (_q, update) => {
      user.envVaultOtp.requestCount = update.$set['envVaultOtp.requestCount'];
      user.envVaultOtp.requestWindowStart = update.$set['envVaultOtp.requestWindowStart'];
      user.envVaultOtp.hash = update.$set['envVaultOtp.hash'];
      user.envVaultOtp.expiresAt = update.$set['envVaultOtp.expiresAt'];
      user.envVaultOtp.attempts = update.$set['envVaultOtp.attempts'];
    });

    for (let i = 0; i < 5; i += 1) {
      const res = await request(app)
        .post('/api/env-vault/request-otp')
        .set('Authorization', 'Bearer super-token');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toBeUndefined();
      expect(JSON.stringify(res.body)).not.toContain('otpToken');
      expect(JSON.stringify(res.body)).not.toContain('otpHash');
    }

    expect(mockSendEnvVaultOtpEmail).toHaveBeenCalledTimes(5);
    expect(mockSendEnvVaultOtpEmail.mock.calls[0][0].otp).toMatch(/^\d{6}$/);

    const blocked = await request(app)
      .post('/api/env-vault/request-otp')
      .set('Authorization', 'Bearer super-token');
    expect(blocked.status).toBe(429);
  });

  test('non-Redis verify-otp rejects expired OTP, enforces 5-attempt lockout, and invalidates on success', async () => {
    const app = createApp();
    const realOtp = '654321';
    const hash = await bcrypt.hash(realOtp, 10);

    // 1. Expired OTP
    const expiredUser = {
      _id: '507f1f77bcf86cd799439011',
      email: superAdminEmail,
      isActive: true,
      envVaultOtp: { hash, expiresAt: new Date(Date.now() - 10_000), attempts: 0 },
    };
    mockUserFindById.mockReturnValueOnce(makeSelectQuery(expiredUser));
    const expRes = await request(app)
      .post('/api/env-vault/verify-otp')
      .set('Authorization', 'Bearer super-token')
      .send({ otp: realOtp });
    expect(expRes.status).toBe(400);
    expect(mockUserUpdateOne).toHaveBeenCalledWith(
      { _id: expiredUser._id },
      expect.objectContaining({
        $unset: { 'envVaultOtp.hash': '', 'envVaultOtp.expiresAt': '' },
      })
    );

    // 2. Attempt limit lockout
    const attemptUser = {
      _id: '507f1f77bcf86cd799439011',
      email: superAdminEmail,
      isActive: true,
      envVaultOtp: { hash, expiresAt: new Date(Date.now() + 600_000), attempts: 0 },
    };
    mockUserFindById.mockImplementation(() => makeSelectQuery(attemptUser));
    mockUserUpdateOne.mockImplementation(async (_q, update) => {
      if (update.$set?.['envVaultOtp.attempts'] !== undefined) {
        attemptUser.envVaultOtp.attempts = update.$set['envVaultOtp.attempts'];
      }
      if (update.$unset) {
        delete attemptUser.envVaultOtp.hash;
        delete attemptUser.envVaultOtp.expiresAt;
      }
    });

    for (let i = 0; i < 4; i += 1) {
      const bad = await request(app)
        .post('/api/env-vault/verify-otp')
        .set('Authorization', 'Bearer super-token')
        .send({ otp: '000000' });
      expect(bad.status).toBe(400);
    }

    const fifth = await request(app)
      .post('/api/env-vault/verify-otp')
      .set('Authorization', 'Bearer super-token')
      .send({ otp: '000000' });
    expect(fifth.status).toBe(429);
    expect(attemptUser.envVaultOtp.hash).toBeUndefined();

    // Real OTP cannot be used after lockout invalidation
    const afterLock = await request(app)
      .post('/api/env-vault/verify-otp')
      .set('Authorization', 'Bearer super-token')
      .send({ otp: realOtp });
    expect(afterLock.status).toBe(400);

    // 3. Valid verification + replay prevention
    attemptUser.envVaultOtp = { hash, expiresAt: new Date(Date.now() + 600_000), attempts: 0 };
    const okRes = await request(app)
      .post('/api/env-vault/verify-otp')
      .set('Authorization', 'Bearer super-token')
      .send({ otp: realOtp });
    expect(okRes.status).toBe(200);
    expect(okRes.body.data.unlockToken).toBeDefined();
    const decoded = jwt.verify(okRes.body.data.unlockToken, process.env.JWT_SECRET);
    expect(decoded.type).toBe('env_vault_unlock');
    expect(attemptUser.envVaultOtp.hash).toBeUndefined();

    const replay = await request(app)
      .post('/api/env-vault/verify-otp')
      .set('Authorization', 'Bearer super-token')
      .send({ otp: realOtp });
    expect(replay.status).toBe(400);
  });

  test('Redis mode enforces attempt limits, verifies valid OTP, and invalidates after verification', async () => {
    process.env.REDIS_ENABLED = 'true';
    const app = createApp();

    const sendRes = await request(app)
      .post('/api/env-vault/request-otp')
      .set('Authorization', 'Bearer super-token');
    expect(sendRes.status).toBe(200);
    expect(sendRes.body.data).toBeUndefined();
    const otp = mockSendEnvVaultOtpEmail.mock.calls[0][0].otp;

    for (let i = 0; i < 4; i += 1) {
      const bad = await request(app)
        .post('/api/env-vault/verify-otp')
        .set('Authorization', 'Bearer super-token')
        .send({ otp: '000000' });
      expect(bad.status).toBe(400);
    }

    const fifth = await request(app)
      .post('/api/env-vault/verify-otp')
      .set('Authorization', 'Bearer super-token')
      .send({ otp: '000000' });
    expect(fifth.status).toBe(429);
    expect(mockRedisStore.has('env_vault_otp:507f1f77bcf86cd799439011')).toBe(false);

    mockSendEnvVaultOtpEmail.mockClear();
    await request(app)
      .post('/api/env-vault/request-otp')
      .set('Authorization', 'Bearer super-token');
    const newOtp = mockSendEnvVaultOtpEmail.mock.calls[0][0].otp;

    const okRes = await request(app)
      .post('/api/env-vault/verify-otp')
      .set('Authorization', 'Bearer super-token')
      .send({ otp: newOtp });
    expect(okRes.status).toBe(200);
    expect(okRes.body.data.unlockToken).toBeDefined();
    expect(mockRedisStore.has('env_vault_otp:507f1f77bcf86cd799439011')).toBe(false);

    const replay = await request(app)
      .post('/api/env-vault/verify-otp')
      .set('Authorization', 'Bearer super-token')
      .send({ otp: newOtp });
    expect(replay.status).toBe(400);
    expect(otp).toMatch(/^\d{6}$/);
  });
});
