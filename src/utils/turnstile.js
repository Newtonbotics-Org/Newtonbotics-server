const crypto = require('crypto');
const logger = require('./logger');
const { getRedisClient } = require('../config/redis');

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TOKEN_TTL_MS = 10 * 60 * 1000;
const MAX_LOCAL_TOKENS = 10000;
const consumedTokens = new Map();

function isRedisEnabled() {
  return process.env.REDIS_ENABLED === 'true';
}

function normalizeIp(ip) {
  if (!ip || typeof ip !== 'string') return '';
  return ip.replace(/^::ffff:/, '').trim();
}

function getClientIp(req) {
  // Only trust cf-connecting-ip when explicitly enabled (e.g., origin locked to Cloudflare)
  if (process.env.TRUST_CLOUDFLARE_IP_HEADER === 'true') {
    const cfIp = req.headers?.['cf-connecting-ip'];
    if (typeof cfIp === 'string' && cfIp.trim()) {
      return normalizeIp(cfIp.split(',')[0]);
    }
  }
  // Express with `trust proxy: 1` derives req.ip from the rightmost proxy hop (Render)
  if (req.ip) {
    return normalizeIp(req.ip);
  }
  return normalizeIp(req.socket?.remoteAddress || 'unknown') || 'unknown';
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function pruneExpiredTokens(now = Date.now()) {
  for (const [key, expiresAt] of consumedTokens.entries()) {
    if (expiresAt <= now) {
      consumedTokens.delete(key);
    }
  }
  while (consumedTokens.size >= MAX_LOCAL_TOKENS) {
    const oldestKey = consumedTokens.keys().next().value;
    if (!oldestKey) break;
    consumedTokens.delete(oldestKey);
  }
}

async function isTokenReplayed(tokenHash) {
  const now = Date.now();
  const localExpiry = consumedTokens.get(tokenHash);
  if (localExpiry && localExpiry > now) {
    return true;
  }
  if (isRedisEnabled()) {
    try {
      const redis = getRedisClient();
      if (redis) {
        const exists = await redis.get(`turnstile:used:${tokenHash}`);
        if (exists) return true;
      }
    } catch (err) {
      logger.warn('Redis Turnstile replay check failed, using local cache', { error: err.message });
    }
  }
  return false;
}

async function markTokenConsumed(tokenHash) {
  const now = Date.now();
  pruneExpiredTokens(now);
  consumedTokens.set(tokenHash, now + TOKEN_TTL_MS);

  if (isRedisEnabled()) {
    try {
      const redis = getRedisClient();
      if (redis) {
        await redis.setEx(`turnstile:used:${tokenHash}`, Math.ceil(TOKEN_TTL_MS / 1000), '1');
      }
    } catch (err) {
      logger.warn('Redis Turnstile token store failed', { error: err.message });
    }
  }
}

function clearConsumedTokensForTest() {
  consumedTokens.clear();
}

async function verifyTurnstileToken(token, remoteIp) {
  const secretKey = process.env.TURNSTILE_SECRET_KEY?.trim();
  const isProd = process.env.NODE_ENV === 'production';
  const enforceFlag = process.env.TURNSTILE_ENFORCE === 'true';

  if (!secretKey) {
    if (isProd || enforceFlag) {
      logger.error('TURNSTILE_SECRET_KEY is not configured while bot protection is enforced');
      return {
        ok: false,
        status: 503,
        code: 'BOT_PROTECTION_UNAVAILABLE',
        message: 'Verification service is temporarily unavailable.',
      };
    }
    // Non-production without secret configured: allow unless a token was explicitly sent for verification
    if (!token) {
      return { ok: true, skipped: true };
    }
    return {
      ok: false,
      status: 400,
      code: 'TURNSTILE_NOT_CONFIGURED',
      message: 'Turnstile secret key is not configured.',
    };
  }

  if (typeof token !== 'string' || !token.trim()) {
    return {
      ok: false,
      status: 400,
      code: 'TURNSTILE_MISSING',
      message: 'Please complete the human verification challenge.',
    };
  }

  const trimmedToken = token.trim();
  if (trimmedToken.length > 2048) {
    return {
      ok: false,
      status: 400,
      code: 'TURNSTILE_INVALID',
      message: 'Invalid verification token.',
    };
  }

  const tokenHash = hashToken(trimmedToken);
  if (await isTokenReplayed(tokenHash)) {
    return {
      ok: false,
      status: 400,
      code: 'TURNSTILE_REPLAYED',
      message: 'Verification token has already been used. Please refresh and try again.',
    };
  }

  // Mark consumed before/alongside verification to prevent concurrent replay races
  await markTokenConsumed(tokenHash);

  const form = new URLSearchParams();
  form.set('secret', secretKey);
  form.set('response', trimmedToken);
  if (remoteIp && remoteIp !== 'unknown') {
    form.set('remoteip', remoteIp);
  }

  try {
    const response = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: AbortSignal.timeout(5000),
    });

    if (!response.ok) {
      logger.warn('Turnstile verify returned non-OK status', { status: response.status });
      return {
        ok: false,
        status: 503,
        code: 'TURNSTILE_UPSTREAM_ERROR',
        message: 'Verification service temporarily unavailable. Please try again.',
      };
    }

    const data = await response.json().catch(() => null);
    if (!data || data.success !== true) {
      const errorCodes = Array.isArray(data?.['error-codes']) ? data['error-codes'] : [];
      logger.warn('Turnstile verification rejected', { errorCodes, remoteIp });
      return {
        ok: false,
        status: 400,
        code: 'TURNSTILE_FAILED',
        message: 'Human verification failed or expired. Please try again.',
        errorCodes,
      };
    }

    return { ok: true, data };
  } catch (err) {
    logger.error('Turnstile verification request error', { error: err.message });
    return {
      ok: false,
      status: 503,
      code: 'TURNSTILE_NETWORK_ERROR',
      message: 'Verification service temporarily unavailable. Please try again.',
    };
  }
}

function requireTurnstile() {
  return async (req, res, next) => {
    const token =
      req.body?.turnstileToken ??
      req.body?.['cf-turnstile-response'] ??
      req.headers?.['cf-turnstile-response'];

    const remoteIp = getClientIp(req);
    const result = await verifyTurnstileToken(token, remoteIp);

    if (!result.ok) {
      return res.status(result.status || 400).json({
        success: false,
        code: result.code,
        message: result.message,
        error: result.message,
      });
    }

    req.turnstileVerified = !result.skipped;
    return next();
  };
}

module.exports = {
  getClientIp,
  verifyTurnstileToken,
  requireTurnstile,
  clearConsumedTokensForTest,
};
