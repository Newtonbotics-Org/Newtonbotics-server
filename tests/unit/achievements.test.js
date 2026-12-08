const express = require('express');
const request = require('supertest');
const { errorHandler } = require('../../src/middleware/errorHandler');

jest.mock('../../src/middleware/auth', () => ({
  verifyToken: (req, res, next) => {
    if (!req.headers.authorization) return res.status(401).json({ success: false });
    const subrolesHeader = req.headers['x-test-subroles'];
    req.user = {
      role: req.headers['x-test-role'] || 'team_member',
      subroles: typeof subrolesHeader === 'string' && subrolesHeader.trim()
        ? subrolesHeader.split(',').map((s) => s.trim())
        : [],
    };
    next();
  },
}));

jest.mock('../../src/models/Achievement', () => ({
  find: jest.fn(),
  findById: jest.fn(),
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
    Achievement.findById.mockReturnValue(query(null));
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

  test('admin list, create, and edit allow only admin, lab_president, lab_vice_president, and social_media_manager', async () => {
    const app = createApp();
    expect((await request(app).get('/achievements/admin')).status).toBe(401);
    expect((await request(app).post('/achievements').send({ competitionName: 'Event', award: 'Gold', date: '2025-01-01' })).status).toBe(401);
    expect((await request(app).post('/achievements').set('Authorization', 'Bearer x').send({ competitionName: 'Event', award: 'Gold', date: '2025-01-01' })).status).toBe(403);
    for (const deniedSubrole of ['finance_manager', 'inventory_manager', 'inventory_management', 'marketing_head']) {
      expect((await request(app).get('/achievements/admin').set('Authorization', 'Bearer x').set('x-test-role', 'team_member').set('x-test-subroles', deniedSubrole)).status).toBe(403);
    }
    expect((await request(app).put('/achievements/507f1f77bcf86cd799439011').set('Authorization', 'Bearer x').send({ isPublished: true })).status).toBe(403);

    for (const subroles of ['lab_president', 'lab_vice_president', 'event_manager', 'project_manager', 'social_media_manager', 'Lab Vice-President']) {
      const res = await request(app)
        .get('/achievements/admin')
        .set('Authorization', 'Bearer x')
        .set('x-test-role', 'team_member')
        .set('x-test-subroles', subroles);
      expect(res.status).toBe(200);
    }
  });

  test('creation publishes by default, ignores non-editable mass assignment, and rejects completely empty payloads', async () => {
    Achievement.create.mockImplementation(async (item) => ({ _id: '507f1f77bcf86cd799439055', ...item }));
    Achievement.findById.mockImplementation((id) => query({ _id: id, competitionName: 'Regional Robotics', isPublished: true }));
    const response = await request(createApp()).post('/achievements')
      .set('Authorization', 'Bearer admin').set('x-test-role', 'admin')
      .send({ competitionName: 'Regional Robotics', award: 'First place', date: '2025-01-01', isAdmin: true });
    expect(response.status).toBe(201);
    expect(Achievement.create).toHaveBeenCalledWith(expect.objectContaining({ isPublished: true }));
    expect(Achievement.create.mock.calls[0][0]).not.toHaveProperty('isAdmin');

    const emptyRes = await request(createApp()).post('/achievements')
      .set('Authorization', 'Bearer admin').set('x-test-role', 'admin')
      .send({ competitionName: '', award: '', date: '', description: '   ' });
    expect(emptyRes.status).toBe(400);
  });

  test('allows creating an achievement without competitionName, award, or date when meaningful data is provided', async () => {
    Achievement.create.mockImplementation(async (item) => ({ _id: '507f1f77bcf86cd799439066', ...item }));
    Achievement.findById.mockImplementation((id) => query({ _id: id, description: 'Won Best Prototype showcase', isPublished: true }));
    const response = await request(createApp()).post('/achievements')
      .set('Authorization', 'Bearer smm').set('x-test-role', 'team_member').set('x-test-subroles', 'social_media_manager')
      .send({
        competitionName: '',
        award: '',
        date: '',
        description: 'Won Best Prototype showcase',
        images: ['https://res.cloudinary.com/demo/showcase.jpg'],
      });
    expect(response.status).toBe(201);
    expect(Achievement.create).toHaveBeenCalledWith(expect.objectContaining({
      competitionName: '',
      award: '',
      date: null,
      description: 'Won Best Prototype showcase',
      isPublished: true,
    }));
  });

  test('admins can publish and unpublish a record', async () => {
    Achievement.findById.mockReturnValue(query({ _id: '507f1f77bcf86cd799439011', teamMembers: [] }));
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

  test('normalizes empty projectId and proofUrl and populates POST responses', async () => {
    const populatedItem = {
      _id: '507f1f77bcf86cd799439099',
      competitionName: 'RoboFest',
      award: 'Winner',
      projectId: null,
      teamMembers: [{ _id: '507f1f77bcf86cd799439012', firstName: 'Ada', lastName: 'Lovelace' }],
      isPublished: false,
    };
    User.countDocuments.mockResolvedValue(1);
    Achievement.create.mockResolvedValue({ _id: '507f1f77bcf86cd799439099' });
    Achievement.findById.mockReturnValue(query(populatedItem));

    const response = await request(createApp()).post('/achievements')
      .set('Authorization', 'Bearer admin').set('x-test-role', 'admin')
      .send({
        competitionName: 'RoboFest',
        award: 'Winner',
        date: '2025-02-15',
        projectId: '',
        proofUrl: '',
        teamMembers: ['507f1f77bcf86cd799439012'],
      });

    expect(response.status).toBe(201);
    expect(Achievement.create).toHaveBeenCalledWith(expect.objectContaining({
      projectId: null,
      proofUrl: '',
      isPublished: true,
    }));
    expect(Achievement.findById).toHaveBeenCalledWith('507f1f77bcf86cd799439099');
    expect(response.body.data.item).toEqual(populatedItem);
  });

  test('allows editing an achievement with an inactive existing member but rejects newly added inactive members', async () => {
    const existingMemberId = '507f1f77bcf86cd799439012';
    const newInactiveMemberId = '507f1f77bcf86cd799439013';
    Achievement.findById.mockReturnValue(query({
      _id: '507f1f77bcf86cd799439011',
      teamMembers: [existingMemberId],
      images: ['https://res.cloudinary.com/demo/award.jpg'],
    }));
    Achievement.findByIdAndUpdate.mockImplementation((_id, update) => query({
      _id: '507f1f77bcf86cd799439011',
      ...update,
    }));

    // Kept existing member (inactive) passes countDocuments without isActive: true
    User.countDocuments.mockResolvedValueOnce(1);
    const keepRes = await request(createApp()).put('/achievements/507f1f77bcf86cd799439011')
      .set('Authorization', 'Bearer admin').set('x-test-role', 'admin')
      .send({
        award: 'First Runner-Up',
        teamMembers: [existingMemberId],
        images: ['https://res.cloudinary.com/demo/award.jpg'],
      });
    expect(keepRes.status).toBe(200);
    expect(User.countDocuments).toHaveBeenCalledWith({ _id: { $in: [existingMemberId] } });
    expect(keepRes.body.data.item.images).toEqual(['https://res.cloudinary.com/demo/award.jpg']);

    // Newly added inactive member fails isActive: true check
    User.countDocuments
      .mockResolvedValueOnce(1) // kept existing
      .mockResolvedValueOnce(0); // newly added inactive
    const addInactiveRes = await request(createApp()).put('/achievements/507f1f77bcf86cd799439011')
      .set('Authorization', 'Bearer admin').set('x-test-role', 'admin')
      .send({
        teamMembers: [existingMemberId, newInactiveMemberId],
      });
    expect(addInactiveRes.status).toBe(400);
    expect(User.countDocuments).toHaveBeenLastCalledWith({
      _id: { $in: [newInactiveMemberId] },
      isActive: true,
    });
  });

  test('admin listing queries all achievements including drafts', async () => {
    Achievement.find.mockReturnValue(query([
      { _id: '1', isPublished: false },
      { _id: '2', isPublished: true },
    ]));
    const response = await request(createApp()).get('/achievements/admin')
      .set('Authorization', 'Bearer admin').set('x-test-role', 'admin');
    expect(response.status).toBe(200);
    expect(Achievement.find).toHaveBeenCalledWith({});
    expect(response.body.data.items).toHaveLength(2);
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