const crypto = require('crypto');
const logger = require('./logger');

const DEDUP_WINDOW_MS = 60 * 1000;
const recentFingerprints = new Map();

const SENSITIVE_KEY_PATTERN = /(password|token|jwt|secret|cookie|authorization|api[-_]?key|otp|mongo|uri|payment|card|cvv)/i;

function sanitizeMetadata(input, depth = 0) {
  if (depth > 3 || input === null || input === undefined) return undefined;
  if (typeof input === 'string') {
    return input
      .replace(/mongodb(\+srv)?:\/\/[^\s]+/gi, 'mongodb://[REDACTED]')
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
      .replace(/(token|secret|password|apikey|api_key)=[^&\s]+/gi, '$1=[REDACTED]')
      .slice(0, 500);
  }
  if (typeof input === 'number' || typeof input === 'boolean') return input;
  if (Array.isArray(input)) {
    return input.slice(0, 10).map((item) => sanitizeMetadata(item, depth + 1));
  }
  if (typeof input === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(input)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeMetadata(v, depth + 1);
      }
    }
    return out;
  }
  return undefined;
}

function parseSentryDsn(dsn) {
  try {
    const url = new URL(dsn);
    const projectId = url.pathname.replace(/^\/+/, '');
    const publicKey = url.username;
    if (!projectId || !publicKey) return null;
    return {
      envelopeUrl: `${url.protocol}//${url.host}/api/${projectId}/envelope/`,
      authHeader: `Sentry sentry_version=7, sentry_key=${publicKey}, sentry_client=newtonbotics-server/1.0`,
    };
  } catch {
    return null;
  }
}

function shouldReportFingerprint(fingerprint) {
  const now = Date.now();
  for (const [k, exp] of recentFingerprints.entries()) {
    if (exp <= now) recentFingerprints.delete(k);
  }
  const existing = recentFingerprints.get(fingerprint);
  if (existing && existing > now) return false;
  if (recentFingerprints.size >= 500) {
    const oldest = recentFingerprints.keys().next().value;
    if (oldest) recentFingerprints.delete(oldest);
  }
  recentFingerprints.set(fingerprint, now + DEDUP_WINDOW_MS);
  return true;
}

async function captureServerError(err, context = {}) {
  const message = sanitizeMetadata(err?.message || String(err || 'UnknownError'));
  const name = err?.name || 'Error';
  const fingerprint = crypto.createHash('sha256').update(`${name}:${message}:${context.path || ''}`).digest('hex').slice(0, 16);

  if (!shouldReportFingerprint(fingerprint)) {
    return { reported: false, deduplicated: true };
  }

  const event = {
    service: 'newtonbotics-server',
    environment: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || 'development',
    release: process.env.SENTRY_RELEASE || process.env.RENDER_GIT_COMMIT || 'local',
    requestId: context.requestId || 'n/a',
    method: context.method,
    path: context.path,
    statusCode: context.statusCode || 500,
    errorName: name,
    message,
    metadata: sanitizeMetadata(context.metadata),
    timestamp: new Date().toISOString(),
  };

  logger.error('Captured server error', event);

  const dsn = process.env.SENTRY_DSN?.trim();
  const allowInTest = process.env.ALLOW_ERROR_TRACKER_IN_TEST === 'true';
  if (!dsn || (process.env.NODE_ENV === 'test' && !allowInTest)) {
    return { reported: false, localOnly: true, event };
  }

  const parsed = parseSentryDsn(dsn);
  if (!parsed) {
    return { reported: false, invalidDsn: true, event };
  }

  const envelopeHeader = JSON.stringify({ event_id: crypto.randomUUID().replace(/-/g, ''), sent_at: event.timestamp });
  const itemHeader = JSON.stringify({ type: 'event' });
  const itemPayload = JSON.stringify({
    level: 'error',
    platform: 'node',
    environment: event.environment,
    release: event.release,
    message: `${name}: ${message}`,
    tags: { service: event.service, requestId: event.requestId },
    extra: event.metadata,
  });

  try {
    await fetch(parsed.envelopeUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-sentry-envelope',
        'X-Sentry-Auth': parsed.authHeader,
      },
      body: `${envelopeHeader}\n${itemHeader}\n${itemPayload}`,
      signal: AbortSignal.timeout(3000),
    });
    return { reported: true, event };
  } catch {
    return { reported: false, transportError: true, event };
  }
}

module.exports = {
  captureServerError,
  sanitizeMetadata,
};
