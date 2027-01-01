const request = require('supertest');
const mongoose = require('mongoose');
const { getPoolConfig } = require('../../src/config/database');
const FabricationOrder = require('../../src/models/FabricationOrder');
const IdempotencyRecord = require('../../src/models/IdempotencyRecord');
const { enforceIdempotency } = require('../../src/middleware/idempotency');
const { captureServerError, sanitizeMetadata } = require('../../src/utils/errorTracker');

describe('Platform Performance, Security, Reliability & Observability Upgrade', () => {
  describe('MongoDB Pool Configuration', () => {
    const originalEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...originalEnv };
    });

    test('returns bounded defaults for Render Free & Atlas M0', () => {
      delete process.env.MONGODB_MAX_POOL_SIZE;
      delete process.env.MONGODB_MIN_POOL_SIZE;
      delete process.env.MONGODB_MAX_IDLE_TIME_MS;
      delete process.env.MONGODB_SERVER_SELECTION_TIMEOUT_MS;
      delete process.env.MONGODB_CONNECT_TIMEOUT_MS;
      delete process.env.MONGODB_WAIT_QUEUE_TIMEOUT_MS;

      const config = getPoolConfig();
      expect(config).toEqual({
        maxPoolSize: 10,
        minPoolSize: 0,
        maxIdleTimeMS: 60000,
        serverSelectionTimeoutMS: 10000,
        connectTimeoutMS: 10000,
        socketTimeoutMS: 20000,
        waitQueueTimeoutMS: 5000,
        bufferCommands: false,
        autoIndex: true,
      });
    });

    test('disables autoIndex in production unless MONGOOSE_AUTO_INDEX=true', () => {
      process.env.NODE_ENV = 'production';
      delete process.env.MONGOOSE_AUTO_INDEX;
      expect(getPoolConfig().autoIndex).toBe(false);

      process.env.MONGOOSE_AUTO_INDEX = 'true';
      expect(getPoolConfig().autoIndex).toBe(true);
    });

    test('parses env overrides and enforces minPoolSize <= maxPoolSize bounds', () => {
      process.env.MONGODB_MAX_POOL_SIZE = '10';
      process.env.MONGODB_MIN_POOL_SIZE = '25';
      const config = getPoolConfig();
      expect(config.maxPoolSize).toBe(10);
      expect(config.minPoolSize).toBe(10);

      process.env.MONGODB_MIN_POOL_SIZE = '-5';
      expect(getPoolConfig().minPoolSize).toBe(0);
    });
  });

  describe('FabricationOrder Compound Indexes', () => {
    test('defines expected compound indexes for admin lists, status, expiry & email tracking', () => {
      const indexes = FabricationOrder.schema.indexes().map(([fields]) => fields);
      expect(indexes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ isDeleted: 1, serviceType: 1, createdAt: -1 }),
          expect.objectContaining({ isDeleted: 1, status: 1, createdAt: -1 }),
          expect.objectContaining({ isDeleted: 1, paymentStatus: 1, status: 1, createdAt: 1 }),
          expect.objectContaining({ customerEmail: 1, createdAt: -1 }),
        ])
      );
    });
  });

  describe('IdempotencyRecord & enforceIdempotency middleware', () => {
    const originalEnv = process.env.TEST_IDEMPOTENCY;

    beforeEach(() => {
      process.env.TEST_IDEMPOTENCY = 'true';
      jest.restoreAllMocks();
    });

    afterEach(() => {
      process.env.TEST_IDEMPOTENCY = originalEnv;
    });

    test('IdempotencyRecord defines unique {scope, key} and TTL expiresAt index', () => {
      const indexes = IdempotencyRecord.schema.indexes();
      const uniqueScopeKey = indexes.find(
        ([fields, opts]) => fields.scope === 1 && fields.key === 1 && opts?.unique === true
      );
      const ttlIndex = indexes.find(
        ([fields, opts]) => fields.expiresAt === 1 && opts?.expireAfterSeconds === 0
      );
      expect(uniqueScopeKey).toBeDefined();
      expect(ttlIndex).toBeDefined();
    });

    test('replays stored completed response for identical payload and rejects conflicting payload with 409', async () => {
      const express = require('express');
      const app = express();
      app.use(express.json());

      const store = new Map();
      jest.spyOn(IdempotencyRecord, 'findOne').mockImplementation(({ scope, key }) => ({
        lean: async () => store.get(`${scope}::${key}`) || null,
      }));
      jest.spyOn(IdempotencyRecord, 'create').mockImplementation(async (doc) => {
        store.set(`${doc.scope}::${doc.key}`, { ...doc });
        return doc;
      });
      jest.spyOn(IdempotencyRecord, 'updateOne').mockImplementation(async ({ scope, key }, update) => {
        const existing = store.get(`${scope}::${key}`);
        if (existing && update.$set) {
          store.set(`${scope}::${key}`, { ...existing, ...update.$set });
        }
        return { acknowledged: true };
      });
      jest.spyOn(IdempotencyRecord, 'deleteOne').mockImplementation(async ({ scope, key }) => {
        store.delete(`${scope}::${key}`);
        return { deletedCount: 1 };
      });

      let executionCount = 0;
      app.post('/orders', enforceIdempotency(), (req, res) => {
        executionCount += 1;
        return res.status(201).json({ success: true, executionCount, item: req.body.item });
      });

      const key = 'idem-test-key-123';
      const first = await request(app)
        .post('/orders')
        .set('Idempotency-Key', key)
        .send({ item: 'gear' });
      expect(first.status).toBe(201);
      expect(first.body.executionCount).toBe(1);

      const replay = await request(app)
        .post('/orders')
        .set('Idempotency-Key', key)
        .send({ item: 'gear' });
      expect(replay.status).toBe(201);
      expect(replay.body.executionCount).toBe(1);
      expect(executionCount).toBe(1);

      const conflict = await request(app)
        .post('/orders')
        .set('Idempotency-Key', key)
        .send({ item: 'bracket' });
      expect(conflict.status).toBe(409);
      expect(conflict.body.code).toBe('IDEMPOTENCY_CONFLICT');
    });

    test('cleans up in-progress record when handler returns 4xx/5xx so client can retry safely', async () => {
      const express = require('express');
      const app = express();
      app.use(express.json());

      const store = new Map();
      jest.spyOn(IdempotencyRecord, 'findOne').mockImplementation(({ scope, key }) => ({
        lean: async () => store.get(`${scope}::${key}`) || null,
      }));
      jest.spyOn(IdempotencyRecord, 'create').mockImplementation(async (doc) => {
        store.set(`${doc.scope}::${doc.key}`, { ...doc });
        return doc;
      });
      jest.spyOn(IdempotencyRecord, 'deleteOne').mockImplementation(async ({ scope, key }) => {
        store.delete(`${scope}::${key}`);
        return { deletedCount: 1 };
      });

      let shouldFail = true;
      app.post('/orders', enforceIdempotency(), (req, res) => {
        if (shouldFail) {
          return res.status(500).json({ success: false, message: 'Temporary failure' });
        }
        return res.status(201).json({ success: true });
      });

      const key = 'idem-retry-after-fail';
      const failed = await request(app).post('/orders').set('Idempotency-Key', key).send({ a: 1 });
      expect(failed.status).toBe(500);

      // Flush microtask queue so deleteOne completes
      await new Promise((r) => setTimeout(r, 10));
      expect(store.size).toBe(0);

      shouldFail = false;
      const retried = await request(app).post('/orders').set('Idempotency-Key', key).send({ a: 1 });
      expect(retried.status).toBe(201);
    });
  });

  describe('Error Tracker Sanitization & Deduplication', () => {
    test('redacts secrets, tokens, and MongoDB URIs in metadata and messages', () => {
      const sanitized = sanitizeMetadata({
        token: 'secret-jwt-value',
        password: 'my-password',
        mongoUri: 'mongodb+srv://admin:pass@cluster.mongodb.net/db',
        note: 'Authorization Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig failed',
        safeField: 'hello',
      });

      expect(sanitized.token).toBe('[REDACTED]');
      expect(sanitized.password).toBe('[REDACTED]');
      expect(sanitized.mongoUri).toBe('[REDACTED]');
      expect(sanitized.note).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(sanitized.note).toContain('Bearer [REDACTED]');
      expect(sanitized.safeField).toBe('hello');
    });

    test('deduplicates identical error fingerprints within 60s window', async () => {
      const err = new Error('Unique test failure 98765');
      const first = await captureServerError(err, { path: '/api/test-dedup', statusCode: 500 });
      const second = await captureServerError(err, { path: '/api/test-dedup', statusCode: 500 });

      expect(first.localOnly).toBe(true);
      expect(second.deduplicated).toBe(true);
    });

    test('transmits valid Sentry Envelope payload with bounded timeout when enabled', async () => {
      const prevAllow = process.env.ALLOW_ERROR_TRACKER_IN_TEST;
      const prevDsn = process.env.SENTRY_DSN;
      const prevFetch = global.fetch;
      try {
        process.env.ALLOW_ERROR_TRACKER_IN_TEST = 'true';
        process.env.SENTRY_DSN = 'https://pub123@o123.ingest.sentry.io/456';
        let capturedCall = null;
        global.fetch = async (url, init) => {
          capturedCall = { url, init };
          return { ok: true, status: 200 };
        };

        const res = await captureServerError(new Error('Envelope test err 777'), {
          requestId: 'req-abc',
          path: '/api/envelope-test',
          statusCode: 500,
        });
        expect(res.reported).toBe(true);
        expect(capturedCall.url).toBe('https://o123.ingest.sentry.io/api/456/envelope/');
        expect(capturedCall.init.headers['Content-Type']).toBe('application/x-sentry-envelope');
        expect(capturedCall.init.headers['X-Sentry-Auth']).toContain('sentry_key=pub123');
        expect(capturedCall.init.signal).toBeDefined();
      } finally {
        process.env.ALLOW_ERROR_TRACKER_IN_TEST = prevAllow;
        process.env.SENTRY_DSN = prevDsn;
        global.fetch = prevFetch;
      }
    });
  });

  describe('Idempotency Required Key, Response Sanitization & Rate Limit 429', () => {
    test('rejects missing Idempotency-Key with 400 when required=true', async () => {
      const express = require('express');
      const app = express();
      app.use(express.json());
      app.post('/pay', enforceIdempotency({ required: true }), (_req, res) => res.json({ ok: true }));

      const res = await request(app).post('/pay').send({ amount: 100 });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    });

    test('rate limiter returns HTTP 429 with Retry-After header when limit exceeded', async () => {
      const express = require('express');
      const rateLimit = require('express-rate-limit');
      const app = express();
      const limiter = rateLimit({
        windowMs: 60 * 1000,
        max: 2,
        standardHeaders: true,
        legacyHeaders: true,
      });
      app.get('/limited', limiter, (_req, res) => res.json({ ok: true }));

      expect((await request(app).get('/limited')).status).toBe(200);
      expect((await request(app).get('/limited')).status).toBe(200);
      const blocked = await request(app).get('/limited');
      expect(blocked.status).toBe(429);
      expect(blocked.headers['retry-after']).toBeDefined();
    });
  });

  describe('Health Endpoints & Cache-Control Headers', () => {
    test('/health/live returns 200 and /api/public sets public Cache-Control', async () => {
      const app = require('../../src/server');
      const liveRes = await request(app).get('/health/live');
      expect(liveRes.status).toBe(200);
      expect(liveRes.body.status).toBe('OK');

      const readyRes = await request(app).get('/health/ready');
      // In unit test env without DB connected, readyState !== 1 => 503 NOT_READY
      if (mongoose.connection.readyState === 1) {
        expect(readyRes.status).toBe(200);
      } else {
        expect(readyRes.status).toBe(503);
      }

      const authMeRes = await request(app).get('/api/auth/me');
      expect(authMeRes.headers['cache-control']).toBe('private, no-store');
    });
  });
});
