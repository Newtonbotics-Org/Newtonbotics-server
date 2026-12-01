const express = require('express');
const request = require('supertest');
const { errorHandler } = require('../../src/middleware/errorHandler');

jest.mock('../../src/middleware/auth', () => ({
  verifyToken: (req, res, next) => {
    if (!req.headers.authorization) return res.status(401).json({ success: false });
    req.user = { role: req.headers['x-test-role'] || 'team_member' };
    next();
  },
  requireAdmin: (req, res, next) => req.user.role === 'admin'
    ? next()
    : res.status(403).json({ success: false }),
}));

jest.mock('../../src/models/Achievement', () => ({
  find: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findByIdAndDelete: jest.fn(),
}));
jest.mock('../../src/models/Project', () => ({ exists: jest.fn() }));
jest.mock('../../src/models/User', () => ({ countDocuments: jest.fn() }));

const Achievement = require('../../src/models/Achievement');
const Project = require('../../src/models/Project');
const User = require('../../src/models/User');
const achievementsRouter = require('../../src/routes/achievements');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/achievements', achievementsRouter);
  app.use(errorHandler);
  return app;
}

function query(result) {
  const value = {
    populate: jest.fn(() => value),
    sort: jest.fn(() => value),
    then(resolve) { resolve(result); },
  };
  return value;
}

describe('Achievements API', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Achievement.find.mockReturnValue(query([]));
    Achievement.findOne.mockReturnValue(query(null));
    Project.exists.mockResolvedValue(true);
    User.countDocuments.mockResolvedValue(0);
  });

  test('public list explicitly queries published achievements newest first', async () => {
    const response = await request(createApp()).get('/achievements');
    expect(response.status).toBe(200);
    expect(Achievement.find).toHaveBeenCalledWith({ isPublished: true });
    expect(Achievement.find.mock.results[0].value.populate).toHaveBeenCalledWith('projectId', 'title');
    expect(Achievement.find.mock.results[0].value.populate).toHaveBeenCalledWith('teamMembers', 'firstName lastName');
    expect(Achievement.find.mock.results[0].value.sort).toHaveBeenCalledWith({ date: -1, createdAt: -1 });
  });

  test('admin list, create, and edit reject unauthorized requests', async () => {
    const app = createApp();
    expect((await request(app).get('/achievements/admin')).status).toBe(401);
    expect((await request(app).post('/achievements').send({ competitionName: 'Event', award: 'Gold', date: '2025-01-01' })).status).toBe(401);
    expect((await request(app).post('/achievements').set('Authorization', 'Bearer x').send({ competitionName: 'Event', award: 'Gold', date: '2025-01-01' })).status).toBe(403);
    expect((await request(app).put('/achievements/507f1f77bcf86cd799439011').set('Authorization', 'Bearer x').send({ isPublished: true })).status).toBe(403);
  });

  test('creation always starts as a draft and ignores publication mass assignment', async () => {
    Achievement.create.mockImplementation(async (item) => item);
    const response = await request(createApp()).post('/achievements')
      .set('Authorization', 'Bearer admin').set('x-test-role', 'admin')
      .send({ competitionName: 'Regional Robotics', award: 'First place', date: '2025-01-01', isPublished: true, isAdmin: true });
    expect(response.status).toBe(201);
    expect(Achievement.create).toHaveBeenCalledWith(expect.objectContaining({ isPublished: false }));
    expect(Achievement.create.mock.calls[0][0]).not.toHaveProperty('isAdmin');
  });

  test('admins can publish and unpublish a record', async () => {
    Achievement.findByIdAndUpdate.mockImplementation((_id, update) => query({ isPublished: update.isPublished }));
    const app = createApp();
    const published = await request(app).put('/achievements/507f1f77bcf86cd799439011')
      .set('Authorization', 'Bearer admin').set('x-test-role', 'admin').send({ isPublished: true });
    const draft = await request(app).put('/achievements/507f1f77bcf86cd799439011')
      .set('Authorization', 'Bearer admin').set('x-test-role', 'admin').send({ isPublished: false });
    expect(published.status).toBe(200);
    expect(draft.status).toBe(200);
    expect(Achievement.findByIdAndUpdate.mock.calls.map((call) => call[1].isPublished)).toEqual([true, false]);
  });

  test('accepts existing projects, active members, and HTTPS achievement images', async () => {
    Project.exists.mockResolvedValue(true);
    User.countDocuments.mockResolvedValue(1);
    Achievement.create.mockImplementation(async (item) => item);
    const response = await request(createApp()).post('/achievements')
      .set('Authorization', 'Bearer admin').set('x-test-role', 'admin')
      .send({
        competitionName: 'Regional Robotics', award: 'Gold', date: '2025-01-01',
        projectId: '507f1f77bcf86cd799439011', teamMembers: ['507f1f77bcf86cd799439012'],
        images: ['https://res.cloudinary.com/demo/award.jpg'],
      });
    expect(response.status).toBe(201);
    expect(Project.exists).toHaveBeenCalledWith({ _id: '507f1f77bcf86cd799439011' });
    expect(User.countDocuments).toHaveBeenCalledWith({
      _id: { $in: ['507f1f77bcf86cd799439012'] }, isActive: true,
    });
    expect(Achievement.create).toHaveBeenCalledWith(expect.objectContaining({
      projectId: '507f1f77bcf86cd799439011',
      teamMembers: ['507f1f77bcf86cd799439012'],
      images: ['https://res.cloudinary.com/demo/award.jpg'],
    }));
  });

  test('rejects malformed dates and IDs', async () => {
    const response = await request(createApp()).post('/achievements')
      .set('Authorization', 'Bearer admin').set('x-test-role', 'admin')
      .send({ competitionName: 'Regional Robotics', award: 'First place', date: 'not-a-date' });
    const badId = await request(createApp()).put('/achievements/not-an-id')
      .set('Authorization', 'Bearer admin').set('x-test-role', 'admin').send({ isPublished: true });
    expect(response.status).toBe(400);
    expect(badId.status).toBe(400);
  });
});