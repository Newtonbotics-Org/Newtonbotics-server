const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { getClientIp } = require('./turnstile');

function createEndpointRateLimiter({ windowMs, max, message }) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => getClientIp(req),
    skip: () =>
      process.env.DISABLE_RATE_LIMIT === 'true' ||
      (process.env.NODE_ENV === 'test' && process.env.TEST_BOT_RATE_LIMIT !== 'true'),
    message: {
      success: false,
      message,
      error: message,
      retryAfter: Math.ceil(windowMs / 1000 / 60),
    },
  });
}

function rejectHoneypot(fieldNames = ['honeypot', 'website', 'companyWebsite']) {
  return (req, res, next) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return next();
    }

    for (const field of fieldNames) {
      const value = body[field];
      if (typeof value === 'string' && value.trim().length > 0) {
        return res.status(400).json({
          success: false,
          code: 'BOT_DETECTED',
          message: 'Invalid submission detected.',
          error: 'Invalid submission detected.',
        });
      }
      if (value !== undefined && value !== null && value !== '' && typeof value !== 'string') {
        return res.status(400).json({
          success: false,
          code: 'BOT_DETECTED',
          message: 'Invalid submission detected.',
          error: 'Invalid submission detected.',
        });
      }
    }

    return next();
  };
}

function createDuplicateGuard({
  ttlMs = 5 * 60 * 1000,
  maxEntries = 5000,
  keyBuilder,
  message = 'Duplicate submission detected. Please wait a few minutes before submitting again.',
}) {
  const recentKeys = new Map();

  function prune(now = Date.now()) {
    for (const [k, exp] of recentKeys.entries()) {
      if (exp <= now) recentKeys.delete(k);
    }
    while (recentKeys.size >= maxEntries) {
      const oldest = recentKeys.keys().next().value;
      if (!oldest) break;
      recentKeys.delete(oldest);
    }
  }

  const middleware = (req, res, next) => {
    const rawKey = keyBuilder(req);
    if (!rawKey) return next();

    const keyHash = crypto.createHash('sha256').update(String(rawKey)).digest('hex');
    const now = Date.now();
    const existingExpiry = recentKeys.get(keyHash);
    if (existingExpiry && existingExpiry > now) {
      return res.status(409).json({
        success: false,
        code: 'DUPLICATE_SUBMISSION',
        message,
        error: message,
      });
    }

    res.on('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 400) {
        const finishedAt = Date.now();
        prune(finishedAt);
        recentKeys.set(keyHash, finishedAt + ttlMs);
      }
    });

    return next();
  };

  middleware.clearForTest = () => recentKeys.clear();
  return middleware;
}

const contactSubmitLimiter = createEndpointRateLimiter({
  windowMs: parseInt(process.env.CONTACT_RATE_LIMIT_WINDOW_MS, 10) || 15 * 60 * 1000,
  max: parseInt(process.env.CONTACT_RATE_LIMIT_MAX, 10) || 5,
  message: 'Too many contact form submissions. Please try again later.',
});

const newsletterSubscribeLimiter = createEndpointRateLimiter({
  windowMs: parseInt(process.env.NEWSLETTER_RATE_LIMIT_WINDOW_MS, 10) || 15 * 60 * 1000,
  max: parseInt(process.env.NEWSLETTER_RATE_LIMIT_MAX, 10) || 5,
  message: 'Too many newsletter subscription attempts. Please try again later.',
});

const otpRequestLimiter = createEndpointRateLimiter({
  windowMs: parseInt(process.env.OTP_RATE_LIMIT_WINDOW_MS, 10) || 15 * 60 * 1000,
  max: parseInt(process.env.OTP_RATE_LIMIT_MAX, 10) || 5,
  message: 'Too many password reset requests. Please try again later.',
});

const registerLimiter = createEndpointRateLimiter({
  windowMs: parseInt(process.env.REGISTER_RATE_LIMIT_WINDOW_MS, 10) || 15 * 60 * 1000,
  max: parseInt(process.env.REGISTER_RATE_LIMIT_MAX, 10) || 5,
  message: 'Too many registration attempts. Please try again later.',
});

module.exports = {
  createEndpointRateLimiter,
  rejectHoneypot,
  createDuplicateGuard,
  contactSubmitLimiter,
  newsletterSubscribeLimiter,
  otpRequestLimiter,
  registerLimiter,
};
