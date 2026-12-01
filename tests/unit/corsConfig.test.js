const express = require('express');
const cors = require('cors');
const request = require('supertest');
const { createCorsOptions, getAllowedOrigins } = require('../../src/config/cors');

function createCorsApp(env) {
  const app = express();
  const corsOptions = createCorsOptions(env);
  app.use(cors(corsOptions));
  app.options('*', cors(corsOptions));
  app.get('/api/test', (_req, res) => {
    res.json({ success: true });
  });
  return app;
}

describe('CORS allowlist configuration', () => {
  test('production mode uses only explicitly configured origins and strips wildcards', () => {
    const origins = getAllowedOrigins({
      NODE_ENV: 'production',
      CORS_ORIGIN: '*, https://newtonbotics.example.com/, https://admin.newtonbotics.example.com',
      FRONTEND_URL: 'https://www.newtonbotics.example.com',
      ADMIN_URL: 'https://portal.newtonbotics.example.com/',
    });

    expect(origins).toEqual([
      'https://newtonbotics.example.com',
      'https://admin.newtonbotics.example.com',
      'https://www.newtonbotics.example.com',
      'https://portal.newtonbotics.example.com',
    ]);
    expect(origins).not.toContain('*');
    expect(origins).not.toContain('http://localhost:3000');
  });

  test('development mode includes local dev origins alongside configured origins', () => {
    const origins = getAllowedOrigins({
      NODE_ENV: 'development',
      CORS_ORIGIN: 'https://staging.newtonbotics.example.com',
    });

    expect(origins).toContain('https://staging.newtonbotics.example.com');
    expect(origins).toContain('http://localhost:3000');
    expect(origins).toContain('http://localhost:3001');
  });

  test('allows trusted origin with credentials and handles OPTIONS preflight', async () => {
    const app = createCorsApp({
      NODE_ENV: 'production',
      CORS_ORIGIN: 'https://newtonbotics.example.com,https://admin.newtonbotics.example.com',
    });

    const getRes = await request(app)
      .get('/api/test')
      .set('Origin', 'https://admin.newtonbotics.example.com');

    expect(getRes.status).toBe(200);
    expect(getRes.headers['access-control-allow-origin']).toBe('https://admin.newtonbotics.example.com');
    expect(getRes.headers['access-control-allow-credentials']).toBe('true');

    const preflightRes = await request(app)
      .options('/api/test')
      .set('Origin', 'https://newtonbotics.example.com')
      .set('Access-Control-Request-Method', 'PUT')
      .set('Access-Control-Request-Headers', 'Authorization,Content-Type,x-env-vault-unlock');

    expect(preflightRes.status).toBe(204);
    expect(preflightRes.headers['access-control-allow-origin']).toBe('https://newtonbotics.example.com');
    expect(preflightRes.headers['access-control-allow-credentials']).toBe('true');
    expect(preflightRes.headers['access-control-allow-methods']).toContain('PUT');
    expect(preflightRes.headers['access-control-allow-headers']).toContain('Authorization');
    expect(preflightRes.headers['access-control-allow-headers']).toContain('x-env-vault-unlock');
  });

  test('rejects untrusted origins and localhost in production without reflecting origin or wildcard', async () => {
    const app = createCorsApp({
      NODE_ENV: 'production',
      CORS_ORIGIN: 'https://newtonbotics.example.com',
    });

    const evilRes = await request(app)
      .get('/api/test')
      .set('Origin', 'https://evil.attacker.example');

    expect(evilRes.headers['access-control-allow-origin']).toBeUndefined();
    expect(evilRes.headers['access-control-allow-credentials']).toBeUndefined();

    const localhostRes = await request(app)
      .get('/api/test')
      .set('Origin', 'http://localhost:3000');

    expect(localhostRes.headers['access-control-allow-origin']).toBeUndefined();
    expect(localhostRes.headers['access-control-allow-credentials']).toBeUndefined();

    const evilPreflight = await request(app)
      .options('/api/test')
      .set('Origin', 'https://evil.attacker.example')
      .set('Access-Control-Request-Method', 'POST');

    expect(evilPreflight.headers['access-control-allow-origin']).toBeUndefined();
    expect(evilPreflight.headers['access-control-allow-credentials']).toBeUndefined();
  });

  test('requests without Origin header succeed without Access-Control-Allow-Origin', async () => {
    const app = createCorsApp({
      NODE_ENV: 'production',
      CORS_ORIGIN: 'https://newtonbotics.example.com',
    });

    const res = await request(app).get('/api/test');
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});
