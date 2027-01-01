const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = rateLimit;
const { getClientIp } = require('./turnstile');

function getRateLimitIpKey(req) {
  const rawIp = getClientIp(req);
  if (!rawIp || rawIp === 'unknown') return 'unknown';
  try {
    return ipKeyGenerator(rawIp);
  } catch {
    return rawIp;
  }
}

function normalizeEmailKey(raw) {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function createEndpointRateLimiter({ windowMs, max, message, keyBuilder, skipSuccessfulRequests = false }) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests,
    keyGenerator: (req) => (keyBuilder ? keyBuilder(req) : getRateLimitIpKey(req)),
    skip: () =>
      process.env.DISABLE_RATE_LIMIT === 'true' ||
      (process.env.NODE_ENV === 'test' && process.env.TEST_BOT_RATE_LIMIT !== 'true'),
    handler: (req, res) => {
      const resetTimeMs = req.rateLimit?.resetTime
        ? new Date(req.rateLimit.resetTime).getTime()
        : Date.now() + windowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetTimeMs - Date.now()) / 1000));
      const retryAfterMinutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
      res.set('Retry-After', String(retryAfterSeconds));
      return res.status(429).json({
        success: false,
        code: 'RATE_LIMIT_EXCEEDED',
        message,
        error: message,
        retryAfter: retryAfterMinutes,
        retryAfterSeconds,
      });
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

const loginIpLimiter = createEndpointRateLimiter({
  windowMs: parseInt(process.env.LOGIN_RATE_LIMIT_WINDOW_MS, 10) || 15 * 60 * 1000,
  max: parseInt(process.env.LOGIN_IP_RATE_LIMIT_MAX, 10) || 30,
  skipSuccessfulRequests: true,
  message: 'Too many failed login attempts from this network. Please try again later.',
});

const loginAccountLimiter = createEndpointRateLimiter({
  windowMs: parseInt(process.env.LOGIN_RATE_LIMIT_WINDOW_MS, 10) || 15 * 60 * 1000,
  max: parseInt(process.env.LOGIN_ACCOUNT_RATE_LIMIT_MAX, 10) || 5,
  skipSuccessfulRequests: true,
  keyBuilder: (req) => {
    const email = normalizeEmailKey(req.body?.email);
    return email ? `login:${getRateLimitIpKey(req)}:${email}` : `login:${getRateLimitIpKey(req)}`;
  },
  message: 'Too many failed login attempts for this account. Please wait and try again.',
});

const contactSubmitLimiter = createEndpointRateLimiter({
  windowMs: parseInt(process.env.CONTACT_RATE_LIMIT_WINDOW_MS, 10) || 15 * 60 * 1000,
  max: parseInt(process.env.CONTACT_RATE_LIMIT_MAX, 10) || 5,
  keyBuilder: (req) => {
    const email = normalizeEmailKey(req.body?.email);
    return email ? `contact:${getRateLimitIpKey(req)}:${email}` : `contact:${getRateLimitIpKey(req)}`;
  },
  message: 'Too many contact form submissions. Please try again later.',
});

const newsletterSubscribeLimiter = createEndpointRateLimiter({
  windowMs: parseInt(process.env.NEWSLETTER_RATE_LIMIT_WINDOW_MS, 10) || 15 * 60 * 1000,
  max: parseInt(process.env.NEWSLETTER_RATE_LIMIT_MAX, 10) || 5,
  keyBuilder: (req) => {
    const email = normalizeEmailKey(req.body?.email);
    return email ? `newsletter:${getRateLimitIpKey(req)}:${email}` : `newsletter:${getRateLimitIpKey(req)}`;
  },
  message: 'Too many newsletter subscription attempts. Please try again later.',
});

const otpRequestLimiter = createEndpointRateLimiter({
  windowMs: parseInt(process.env.OTP_RATE_LIMIT_WINDOW_MS, 10) || 10 * 60 * 1000,
  max: parseInt(process.env.OTP_RATE_LIMIT_MAX, 10) || 3,
  keyBuilder: (req) => {
    const email = normalizeEmailKey(req.body?.email);
    return email ? `otp:${email}` : `otp:${getRateLimitIpKey(req)}`;
  },
  message: 'Too many OTP requests. Please wait before requesting another code.',
});

const otpVerifyLimiter = createEndpointRateLimiter({
  windowMs: parseInt(process.env.OTP_VERIFY_RATE_LIMIT_WINDOW_MS, 10) || 10 * 60 * 1000,
  max: parseInt(process.env.OTP_VERIFY_RATE_LIMIT_MAX, 10) || 5,
  keyBuilder: (req) => {
    const email = normalizeEmailKey(req.body?.email);
    return email ? `otp-verify:${getRateLimitIpKey(req)}:${email}` : `otp-verify:${getRateLimitIpKey(req)}`;
  },
  message: 'Too many OTP verification attempts. Please try again later.',
});

const passwordResetLimiter = createEndpointRateLimiter({
  windowMs: parseInt(process.env.PASSWORD_RESET_RATE_LIMIT_WINDOW_MS, 10) || 60 * 60 * 1000,
  max: parseInt(process.env.PASSWORD_RESET_RATE_LIMIT_MAX, 10) || 3,
  message: 'Too many password reset attempts. Please try again later.',
});

const registerLimiter = createEndpointRateLimiter({
  windowMs: parseInt(process.env.REGISTER_RATE_LIMIT_WINDOW_MS, 10) || 60 * 60 * 1000,
  max: parseInt(process.env.REGISTER_RATE_LIMIT_MAX, 10) || 5,
  message: 'Too many registration attempts. Please try again later.',
});

const publicReadLimiter = createEndpointRateLimiter({
  windowMs: parseInt(process.env.PUBLIC_READ_RATE_LIMIT_WINDOW_MS, 10) || 60 * 1000,
  max: parseInt(process.env.PUBLIC_READ_RATE_LIMIT_MAX, 10) || 120,
  message: 'Too many public API requests. Please slow down and try again.',
});

const authenticatedReadLimiter = createEndpointRateLimiter({
  windowMs: parseInt(process.env.AUTH_READ_RATE_LIMIT_WINDOW_MS, 10) || 60 * 1000,
  max: parseInt(process.env.AUTH_READ_RATE_LIMIT_MAX, 10) || 300,
  keyBuilder: (req) => (req.user?.id ? `read:${req.user.id}` : `read:${getRateLimitIpKey(req)}`),
  message: 'Too many API read requests. Please slow down and try again.',
});

const adminMutationLimiter = createEndpointRateLimiter({
  windowMs: parseInt(process.env.ADMIN_MUTATION_RATE_LIMIT_WINDOW_MS, 10) || 60 * 1000,
  max: parseInt(process.env.ADMIN_MUTATION_RATE_LIMIT_MAX, 10) || 60,
  keyBuilder: (req) => (req.user?.id ? `admin-mut:${req.user.id}` : `admin-mut:${getRateLimitIpKey(req)}`),
  message: 'Too many administrative changes in a short period. Please try again shortly.',
});

const projectRequestLimiter = createEndpointRateLimiter({
  windowMs: parseInt(process.env.PROJECT_REQUEST_RATE_LIMIT_WINDOW_MS, 10) || 15 * 60 * 1000,
  max: parseInt(process.env.PROJECT_REQUEST_RATE_LIMIT_MAX, 10) || 10,
  keyBuilder: (req) => (req.user?.id ? `projreq:${req.user.id}` : `projreq:${getRateLimitIpKey(req)}`),
  message: 'Too many project requests submitted. Please try again later.',
});

const uploadLimiter = createEndpointRateLimiter({
  windowMs: parseInt(process.env.UPLOAD_RATE_LIMIT_WINDOW_MS, 10) || 60 * 1000,
  max: parseInt(process.env.UPLOAD_RATE_LIMIT_MAX, 10) || 10,
  keyBuilder: (req) => (req.user?.id ? `upload:${req.user.id}` : `upload:${getRateLimitIpKey(req)}`),
  message: 'Too many upload requests. Please try again later.',
});

const exportLimiter = createEndpointRateLimiter({
  windowMs: parseInt(process.env.EXPORT_RATE_LIMIT_WINDOW_MS, 10) || 60 * 1000,
  max: parseInt(process.env.EXPORT_RATE_LIMIT_MAX, 10) || 10,
  keyBuilder: (req) => (req.user?.id ? `export:${req.user.id}` : `export:${getRateLimitIpKey(req)}`),
  message: 'Too many export requests. Please try again later.',
});

module.exports = {
  getRateLimitIpKey,
  createEndpointRateLimiter,
  rejectHoneypot,
  createDuplicateGuard,
  loginIpLimiter,
  loginAccountLimiter,
  contactSubmitLimiter,
  newsletterSubscribeLimiter,
  otpRequestLimiter,
  otpVerifyLimiter,
  passwordResetLimiter,
  registerLimiter,
  publicReadLimiter,
  authenticatedReadLimiter,
  adminMutationLimiter,
  projectRequestLimiter,
  uploadLimiter,
  exportLimiter,
};
