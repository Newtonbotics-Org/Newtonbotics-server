const DEV_DEFAULT_ORIGINS = [
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:3002',
  'http://localhost:3003',
  'http://localhost:3005',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
  'http://127.0.0.1:3002',
  'http://127.0.0.1:3003',
  'http://127.0.0.1:3005',
];

function normalizeOrigin(origin) {
  if (typeof origin !== 'string') return null;
  const trimmed = origin.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed === '*') return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function getAllowedOrigins(env = process.env) {
  const configured = [
    ...(env.CORS_ORIGIN ? env.CORS_ORIGIN.split(',') : []),
    env.FRONTEND_URL,
    env.ADMIN_URL,
  ]
    .map(normalizeOrigin)
    .filter(Boolean);

  const isProduction = env.NODE_ENV === 'production';
  const origins = isProduction ? configured : [...configured, ...DEV_DEFAULT_ORIGINS];

  return Array.from(new Set(origins));
}

function createCorsOptions(env = process.env) {
  const allowedOrigins = getAllowedOrigins(env);
  const allowedSet = new Set(allowedOrigins);

  return {
    origin(requestOrigin, callback) {
      // Allow requests without an Origin header (e.g. same-origin, server-to-server, curl)
      if (!requestOrigin) {
        return callback(null, true);
      }

      const normalized = normalizeOrigin(requestOrigin);
      if (normalized && allowedSet.has(normalized)) {
        return callback(null, true);
      }

      return callback(null, false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'x-env-vault-unlock'],
    optionsSuccessStatus: 204,
  };
}

module.exports = {
  DEV_DEFAULT_ORIGINS,
  normalizeOrigin,
  getAllowedOrigins,
  createCorsOptions,
};
