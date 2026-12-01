const express = require('express');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { errorHandler } = require('../../src/middleware/errorHandler');

const mockRedisStore = new Map();
const mockRedisClient = {
  get: jest.fn(async (key) => (mockRedisStore.has(key) ? mockRedisStore.get(key) : null)),
  set: jest.fn(async (key, val, options = {}) => {
    if (options.NX && mockRedisStore.has(key)) {
      return null;
    }
    mockRedisStore.set(key, String(val));
    return 'OK';
  }),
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

const mockUserFindOne = jest.fn();
const mockUserUpdateOne = jest.fn();
const mockUserFindById = jest.fn();
const mockUserFindOneAndUpdate = jest.fn();
jest.mock('../../src/models/User', () => ({
  findOne: mockUserFindOne,
  updateOne: mockUserUpdateOne,
  findById: mockUserFindById,
  findOneAndUpdate: mockUserFindOneAndUpdate,
}));

jest.mock('../../src/models/RoleApproval', () => ({}));
jest.mock('../../src/middleware/auth', () => ({
  authRateLimit: (_req, _res, next) => next(),
  verifyToken: (_req, _res, next) => next(),
}));

const mockSendOtpEmail = jest.fn();
jest.mock('../../src/services/emailService', () => ({
  sendPasswordResetEmail: jest.fn(),
  sendPasswordResetOtpEmail: mockSendOtpEmail,
}));

jest.mock('../../src/utils/logger', () => ({
  logAuth: jest.fn(),
  logError: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const authRouter = require('../../src/routes/auth');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);
  app.use(errorHandler);
  return app;
}

function makeSelectQuery(user) {
  return {
    select: jest.fn().mockResolvedValue(user),
  };
}

describe('Password reset OTP security (Redis & non-Redis)', () => {
  const originalJwtSecret = process.env.JWT_SECRET;
  const originalRedisEnabled = process.env.REDIS_ENABLED;

  beforeAll(() => {
    process.env.JWT_SECRET = 'test-jwt-secret-for-otp-security';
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

  test('non-Redis forgot-password-otp does not reveal email existence or return otpToken/hash', async () => {
    const app = createApp();

    // Non-existent email
    mockUserFindOne.mockReturnValue(makeSelectQuery(null));
    const missingRes = await request(app)
      .post('/api/auth/forgot-password-otp')
      .send({ email: 'missing@example.com' });

    expect(missingRes.status).toBe(200);
    expect(missingRes.body.success).toBe(true);
    expect(missingRes.body.data).toBeUndefined();
    expect(mockSendOtpEmail).not.toHaveBeenCalled();

    // Existing active user
    const user = { _id: 'user-1', email: 'alice@example.com', isActive: true, passwordResetOtp: {} };
    mockUserFindOne.mockReturnValue(makeSelectQuery(user));
    mockUserUpdateOne.mockResolvedValue({ modifiedCount: 1 });

    const okRes = await request(app)
      .post('/api/auth/forgot-password-otp')
      .send({ email: 'alice@example.com' });

    expect(okRes.status).toBe(200);
    expect(okRes.body.success).toBe(true);
    expect(okRes.body.message).toBe(missingRes.body.message);
    expect(okRes.body.data).toBeUndefined();
    expect(JSON.stringify(okRes.body)).not.toContain('otpToken');
    expect(JSON.stringify(okRes.body)).not.toContain('otpHash');

    expect(mockUserUpdateOne).toHaveBeenCalledWith(
      { _id: 'user-1' },
      expect.objectContaining({
        $set: expect.objectContaining({
          'passwordResetOtp.hash': expect.any(String),
          'passwordResetOtp.expiresAt': expect.any(Date),
          'passwordResetOtp.attempts': 0,
          'passwordResetOtp.requestCount': 1,
        }),
      })
    );
    expect(mockSendOtpEmail).toHaveBeenCalledWith({
      email: 'alice@example.com',
      otp: expect.stringMatching(/^\d{6}$/),
    });
  });

  test('non-Redis forgot-password-otp enforces rate limit (429 after 5 requests)', async () => {
    const app = createApp();
    const user = {
      _id: 'user-rate',
      email: 'ratelimit@example.com',
      isActive: true,
      passwordResetOtp: { requestCount: 0, requestWindowStart: null },
    };
    mockUserFindOne.mockImplementation(() => makeSelectQuery(user));
    mockUserUpdateOne.mockImplementation(async (_q, update) => {
      user.passwordResetOtp.requestCount = update.$set['passwordResetOtp.requestCount'];
      user.passwordResetOtp.requestWindowStart = update.$set['passwordResetOtp.requestWindowStart'];
    });

    for (let i = 0; i < 5; i += 1) {
      const res = await request(app)
        .post('/api/auth/forgot-password-otp')
        .send({ email: 'ratelimit@example.com' });
      expect(res.status).toBe(200);
    }

    const blockedRes = await request(app)
      .post('/api/auth/forgot-password-otp')
      .send({ email: 'ratelimit@example.com' });
    expect(blockedRes.status).toBe(429);
  });

  test('non-Redis verify-reset-otp rejects expired OTP and clears stored state', async () => {
    const app = createApp();
    const hash = await bcrypt.hash('123456', 10);
    mockUserFindOne.mockReturnValue(
      makeSelectQuery({
        _id: 'user-exp',
        email: 'expired@example.com',
        isActive: true,
        passwordResetOtp: {
          hash,
          expiresAt: new Date(Date.now() - 60_000),
          attempts: 0,
        },
      })
    );

    const res = await request(app)
      .post('/api/auth/verify-reset-otp')
      .send({ email: 'expired@example.com', otp: '123456' });

    expect(res.status).toBe(400);
    expect(mockUserUpdateOne).toHaveBeenCalledWith(
      { _id: 'user-exp' },
      expect.objectContaining({
        $unset: { 'passwordResetOtp.hash': '', 'passwordResetOtp.expiresAt': '' },
      })
    );
  });

  test('non-Redis verify-reset-otp enforces attempt limits and invalidates OTP after 5 failures', async () => {
    const app = createApp();
    const hash = await bcrypt.hash('654321', 10);
    const user = {
      _id: 'user-attempts',
      email: 'attempts@example.com',
      isActive: true,
      passwordResetOtp: {
        hash,
        expiresAt: new Date(Date.now() + 600_000),
        attempts: 0,
      },
    };

    mockUserFindOne.mockImplementation(() => makeSelectQuery(user));
    mockUserUpdateOne.mockImplementation(async (_q, update) => {
      if (update.$set && update.$set['passwordResetOtp.attempts'] !== undefined) {
        user.passwordResetOtp.attempts = update.$set['passwordResetOtp.attempts'];
      }
      if (update.$unset) {
        delete user.passwordResetOtp.hash;
        delete user.passwordResetOtp.expiresAt;
      }
    });

    for (let i = 0; i < 4; i += 1) {
      const failRes = await request(app)
        .post('/api/auth/verify-reset-otp')
        .send({ email: 'attempts@example.com', otp: '000000' });
      expect(failRes.status).toBe(400);
    }

    const fifthFail = await request(app)
      .post('/api/auth/verify-reset-otp')
      .send({ email: 'attempts@example.com', otp: '000000' });
    expect(fifthFail.status).toBe(429);
    expect(user.passwordResetOtp.hash).toBeUndefined();

    // Even the real OTP cannot be used once invalidated
    const afterLockout = await request(app)
      .post('/api/auth/verify-reset-otp')
      .send({ email: 'attempts@example.com', otp: '654321' });
    expect(afterLockout.status).toBe(400);
  });

  test('non-Redis verify-reset-otp succeeds once and invalidates OTP against replay', async () => {
    const app = createApp();
    const hash = await bcrypt.hash('246810', 10);
    const user = {
      _id: 'user-ok',
      email: 'verifyok@example.com',
      isActive: true,
      passwordResetOtp: {
        hash,
        expiresAt: new Date(Date.now() + 600_000),
        attempts: 0,
      },
    };

    mockUserFindOne.mockImplementation(() => makeSelectQuery(user));
    mockUserUpdateOne.mockImplementation(async (_q, update) => {
      if (update.$unset) {
        delete user.passwordResetOtp.hash;
        delete user.passwordResetOtp.expiresAt;
      }
    });

    const okRes = await request(app)
      .post('/api/auth/verify-reset-otp')
      .send({ email: 'verifyok@example.com', otp: '246810' });

    expect(okRes.status).toBe(200);
    expect(okRes.body.success).toBe(true);
    const decoded = jwt.verify(okRes.body.data.token, process.env.JWT_SECRET);
    expect(decoded.sub).toBe('user-ok');
    expect(decoded.type).toBe('password_reset_otp');

    // Replay with same OTP must fail
    const replayRes = await request(app)
      .post('/api/auth/verify-reset-otp')
      .send({ email: 'verifyok@example.com', otp: '246810' });
    expect(replayRes.status).toBe(400);
  });

  test('Redis mode enforces attempt limits, verifies valid OTP, and invalidates after verification', async () => {
    process.env.REDIS_ENABLED = 'true';
    const app = createApp();
    const user = { _id: 'user-redis', email: 'redis@example.com', isActive: true };
    mockUserFindOne.mockImplementation(() => makeSelectQuery(user));

    const sendRes = await request(app)
      .post('/api/auth/forgot-password-otp')
      .send({ email: 'redis@example.com' });

    expect(sendRes.status).toBe(200);
    expect(sendRes.body.data).toBeUndefined();
    const sentOtp = mockSendOtpEmail.mock.calls[0][0].otp;

    // 4 wrong attempts -> 400, 5th wrong attempt -> 429 & deletes OTP
    for (let i = 0; i < 4; i += 1) {
      const bad = await request(app)
        .post('/api/auth/verify-reset-otp')
        .send({ email: 'redis@example.com', otp: '000000' });
      expect(bad.status).toBe(400);
    }
    const fifth = await request(app)
      .post('/api/auth/verify-reset-otp')
      .send({ email: 'redis@example.com', otp: '000000' });
    expect(fifth.status).toBe(429);
    expect(mockRedisStore.has('password_reset_otp:user-redis')).toBe(false);

    // Re-issue OTP and verify successfully
    mockSendOtpEmail.mockClear();
    await request(app).post('/api/auth/forgot-password-otp').send({ email: 'redis@example.com' });
    const newOtp = mockSendOtpEmail.mock.calls[0][0].otp;
    expect(sentOtp).toMatch(/^\d{6}$/);

    const okRes = await request(app)
      .post('/api/auth/verify-reset-otp')
      .send({ email: 'redis@example.com', otp: newOtp });
    expect(okRes.status).toBe(200);
    expect(mockRedisStore.has('password_reset_otp:user-redis')).toBe(false);

    // Replay fails
    const replayRes = await request(app)
      .post('/api/auth/verify-reset-otp')
      .send({ email: 'redis@example.com', otp: newOtp });
    expect(replayRes.status).toBe(400);
  });

  test('Redis mode enforces single-use jti on reset-password-otp and blocks replay & concurrent reuse', async () => {
    process.env.REDIS_ENABLED = 'true';
    const app = createApp();
    const userDoc = {
      _id: 'user-reset-redis',
      email: 'reset-redis@example.com',
      isActive: true,
      passwordHash: 'old-hash',
      save: jest.fn(async () => userDoc),
    };
    mockUserFindById.mockResolvedValue(userDoc);
    mockRedisStore.set('refresh_token:user-reset-redis', 'active-refresh');
    mockRedisStore.set('unrelated:key', 'keep-me');

    const jti = 'redis-jti-123';
    const resetToken = jwt.sign(
      { sub: 'user-reset-redis', type: 'password_reset_otp', jti },
      process.env.JWT_SECRET,
      { expiresIn: '15m' }
    );

    const [resA, resB] = await Promise.all([
      request(app)
        .post('/api/auth/reset-password-otp')
        .send({ token: resetToken, newPassword: 'NewStrong@Password1' }),
      request(app)
        .post('/api/auth/reset-password-otp')
        .send({ token: resetToken, newPassword: 'OtherStrong@Password2' }),
    ]);

    expect([resA.status, resB.status].sort()).toEqual([200, 400]);
    expect(userDoc.save).toHaveBeenCalledTimes(1);
    expect(mockRedisStore.get(`blacklist:reset_otp_jti:${jti}`)).toBe('1');
    expect(mockRedisStore.has('refresh_token:user-reset-redis')).toBe(false);
    expect(mockRedisStore.get('unrelated:key')).toBe('keep-me');

    // Explicit sequential replay also fails
    const replayRes = await request(app)
      .post('/api/auth/reset-password-otp')
      .send({ token: resetToken, newPassword: 'ThirdStrong@Password3' });
    expect(replayRes.status).toBe(400);
    expect(userDoc.save).toHaveBeenCalledTimes(1);
  });

  test('Non-Redis mode enforces single-use jti in MongoDB on reset-password-otp and rejects replay/concurrent reuse', async () => {
    process.env.REDIS_ENABLED = 'false';
    const app = createApp();
    const hash = await bcrypt.hash('135790', 10);
    const userDoc = {
      _id: 'user-reset-mongo',
      email: 'reset-mongo@example.com',
      isActive: true,
      passwordHash: 'old-hash',
      passwordResetOtp: {
        hash,
        expiresAt: new Date(Date.now() + 600_000),
        attempts: 0,
      },
      save: jest.fn(async () => userDoc),
    };

    mockUserFindOne.mockImplementation(() => makeSelectQuery(userDoc));
    mockUserUpdateOne.mockImplementation(async (_q, update) => {
      if (update.$unset) {
        delete userDoc.passwordResetOtp.hash;
        delete userDoc.passwordResetOtp.expiresAt;
      }
      if (update.$set) {
        Object.entries(update.$set).forEach(([k, v]) => {
          const field = k.replace('passwordResetOtp.', '');
          userDoc.passwordResetOtp[field] = v;
        });
      }
    });
    mockUserFindById.mockResolvedValue(userDoc);
    mockUserFindOneAndUpdate.mockImplementation(async (filter) => {
      if (
        String(filter._id) === String(userDoc._id) &&
        userDoc.passwordResetOtp.resetTokenJti &&
        filter['passwordResetOtp.resetTokenJti'] === userDoc.passwordResetOtp.resetTokenJti &&
        userDoc.passwordResetOtp.resetTokenExpiresAt > new Date()
      ) {
        delete userDoc.passwordResetOtp.resetTokenJti;
        delete userDoc.passwordResetOtp.resetTokenExpiresAt;
        return userDoc;
      }
      return null;
    });

    const verifyRes = await request(app)
      .post('/api/auth/verify-reset-otp')
      .send({ email: 'reset-mongo@example.com', otp: '135790' });
    expect(verifyRes.status).toBe(200);
    const resetToken = verifyRes.body.data.token;
    expect(userDoc.passwordResetOtp.resetTokenJti).toBeDefined();

    const [resA, resB] = await Promise.all([
      request(app)
        .post('/api/auth/reset-password-otp')
        .send({ token: resetToken, newPassword: 'NewStrong@Password1' }),
      request(app)
        .post('/api/auth/reset-password-otp')
        .send({ token: resetToken, newPassword: 'OtherStrong@Password2' }),
    ]);

    expect([resA.status, resB.status].sort()).toEqual([200, 400]);
    expect(userDoc.save).toHaveBeenCalledTimes(1);
    expect(userDoc.passwordResetOtp.resetTokenJti).toBeUndefined();

    // Sequential replay fails
    const replayRes = await request(app)
      .post('/api/auth/reset-password-otp')
      .send({ token: resetToken, newPassword: 'ThirdStrong@Password3' });
    expect(replayRes.status).toBe(400);
    expect(userDoc.save).toHaveBeenCalledTimes(1);
  });

  test('reset-password-otp rejects expired tokens and tokens missing jti', async () => {
    process.env.REDIS_ENABLED = 'false';
    const app = createApp();

    const expiredToken = jwt.sign(
      { sub: 'user-1', type: 'password_reset_otp', jti: 'expired-jti' },
      process.env.JWT_SECRET,
      { expiresIn: -10 }
    );
    const expiredRes = await request(app)
      .post('/api/auth/reset-password-otp')
      .send({ token: expiredToken, newPassword: 'NewStrong@Password1' });
    expect(expiredRes.status).toBe(400);

    const noJtiToken = jwt.sign(
      { sub: 'user-1', type: 'password_reset_otp' },
      process.env.JWT_SECRET,
      { expiresIn: '15m' }
    );
    const noJtiRes = await request(app)
      .post('/api/auth/reset-password-otp')
      .send({ token: noJtiToken, newPassword: 'NewStrong@Password1' });
    expect(noJtiRes.status).toBe(400);
  });
});
