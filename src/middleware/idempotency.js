const crypto = require('crypto');
const mongoose = require('mongoose');
const IdempotencyRecord = require('../models/IdempotencyRecord');
const { getClientIp } = require('../utils/turnstile');
const logger = require('../utils/logger');

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function hashPayload(body) {
  return crypto.createHash('sha256').update(stableStringify(body ?? {})).digest('hex');
}

const SENSITIVE_RESPONSE_KEYS = new Set([
  'passwordHash',
  'accessToken',
  'refreshToken',
  'token',
  'trackingToken',
  'secret',
  'otp',
]);

function sanitizeResponseBody(value, depth = 0) {
  if (depth > 4 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => sanitizeResponseBody(item, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_RESPONSE_KEYS.has(k)) continue;
    out[k] = sanitizeResponseBody(v, depth + 1);
  }
  return out;
}

function enforceIdempotency({ required = false, cleanupOnServerError = true, ttlMs = 24 * 60 * 60 * 1000 } = {}) {
  return async (req, res, next) => {
    const rawKey = req.headers?.['idempotency-key'];
    const key = typeof rawKey === 'string' ? rawKey.trim() : '';

    if (!key) {
      if (required) {
        return res.status(400).json({
          success: false,
          code: 'IDEMPOTENCY_KEY_REQUIRED',
          message: 'Idempotency-Key header is required.',
        });
      }
      return next();
    }

    if (key.length > 128) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_IDEMPOTENCY_KEY',
        message: 'Idempotency-Key cannot exceed 128 characters.',
      });
    }

    // Skip DB idempotency if mongoose isn't connected (e.g., unit tests with mocked models)
    if (mongoose.connection.readyState !== 1 && process.env.TEST_IDEMPOTENCY !== 'true') {
      return next();
    }

    const actor = req.user?.id ? `user:${req.user.id}` : `ip:${getClientIp(req)}`;
    const scope = `${actor}:${req.method}:${req.baseUrl}${req.path}`;
    const payloadHash = hashPayload(req.body);
    const expiresAt = new Date(Date.now() + ttlMs);

    try {
      const existing = await IdempotencyRecord.findOne({ scope, key }).lean();
      if (existing) {
        if (existing.payloadHash !== payloadHash) {
          return res.status(409).json({
            success: false,
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'Idempotency-Key was already used with a different request payload.',
          });
        }
        if (existing.status === 'in_progress') {
          return res.status(409).json({
            success: false,
            code: 'IDEMPOTENCY_IN_PROGRESS',
            message: 'A request with this Idempotency-Key is already in progress.',
          });
        }
        if (existing.status === 'completed') {
          return res.status(existing.responseStatus || 200).json(existing.responseBody);
        }
      }

      await IdempotencyRecord.create({
        scope,
        key,
        payloadHash,
        status: 'in_progress',
        expiresAt,
      });
    } catch (err) {
      if (err?.code === 11000) {
        return res.status(409).json({
          success: false,
          code: 'IDEMPOTENCY_IN_PROGRESS',
          message: 'A request with this Idempotency-Key is already in progress.',
        });
      }
      logger.warn('Idempotency store unavailable; continuing without persistence', { error: err.message });
      return next();
    }

    const originalJson = res.json.bind(res);
    res.json = (body) => {
      const statusCode = res.statusCode || 200;
      if (statusCode >= 200 && statusCode < 400) {
        IdempotencyRecord.updateOne(
          { scope, key },
          { $set: { status: 'completed', responseStatus: statusCode, responseBody: sanitizeResponseBody(body) } }
        ).catch((err) => {
          logger.warn('Failed to persist idempotency response', { error: err.message });
        });
      } else if (statusCode < 500 || cleanupOnServerError) {
        IdempotencyRecord.deleteOne({ scope, key, status: 'in_progress' }).catch(() => {});
      }
      return originalJson(body);
    };

    return next();
  };
}

module.exports = {
  enforceIdempotency,
  hashPayload,
};
