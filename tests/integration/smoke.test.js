const request = require('supertest');

let app;

beforeAll(async () => {
  process.env.NODE_ENV = 'test';
  process.env.REDIS_ENABLED = 'false';
  process.env.JWT_SECRET = 'test-secret';
  // Use test MongoDB URI when NODE_ENV=test (database.js reads MONGODB_URI_TEST)
  const testMongoUri =
    process.env.MONGODB_URI_TEST ||
    process.env.MONGODB_URI ||
    'mongodb://127.0.0.1:27017/newtonbotics_test';
  process.env.MONGODB_URI_TEST = testMongoUri;
  process.env.MONGODB_URI = testMongoUri;

  app = require('../../src/server');
});

describe('Smoke: core routes', () => {
  it('GET /health should return OK', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('status', 'OK');
  });

  it('GET /api/projects placeholder should respond', async () => {
    const res = await request(app).get('/api/projects');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('success', true);
  });

  it('GET /api/workshops placeholder should respond', async () => {
    const res = await request(app).get('/api/workshops');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('success', true);
  });

  it('GET /api/events placeholder should respond', async () => {
    const res = await request(app).get('/api/events');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('success', true);
  });

  it('GET /api/inventory placeholder should respond', async () => {
    const res = await request(app).get('/api/inventory');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('success', true);
  });

  it('GET /api/news placeholder should respond', async () => {
    const res = await request(app).get('/api/news');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('success', true);
  });

  it('GET /api/media placeholder should respond', async () => {
    const res = await request(app).get('/api/media');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('success', true);
  });

  it('GET /api/contact placeholder should respond', async () => {
    const res = await request(app).get('/api/contact');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('success', true);
  });

  it('GET /api/messages placeholder should respond', async () => {
    const res = await request(app).get('/api/messages');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('success', true);
  });
});


