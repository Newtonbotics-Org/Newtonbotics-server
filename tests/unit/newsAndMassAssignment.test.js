const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const { errorHandler } = require('../../src/middleware/errorHandler');
const auth = require('../../src/middleware/auth');

const News = require('../../src/models/News');
const NewsCategory = require('../../src/models/NewsCategory');
const Media = require('../../src/models/Media');
const Workshop = require('../../src/models/Workshop');
const Resource = require('../../src/models/Resource');
const Project = require('../../src/models/Project');
const Event = require('../../src/models/Event');
const ResearchArea = require('../../src/models/ResearchArea');
const Subrole = require('../../src/models/Subrole');
const User = require('../../src/models/User');

jest.spyOn(auth, 'optionalAuth').mockImplementation((req, _res, next) => {
  if (req.headers.authorization) {
    req.user = {
      id: req.headers['x-test-user-id'] || '507f1f77bcf86cd799439011',
      role: req.headers['x-test-role'] || 'student',
      permissions: req.headers['x-test-permissions'] ? String(req.headers['x-test-permissions']).split(',') : [],
    };
  }
  next();
});

jest.spyOn(auth, 'verifyToken').mockImplementation((req, res, next) => {
  if (!req.headers.authorization) {
    return res.status(401).json({ success: false });
  }
  req.user = {
    id: req.headers['x-test-user-id'] || '507f1f77bcf86cd799439011',
    role: req.headers['x-test-role'] || 'admin',
    permissions: req.headers['x-test-permissions'] ? String(req.headers['x-test-permissions']).split(',') : [],
  };
  next();
});

jest.spyOn(auth, 'requireProjectLeaderOrOwner').mockImplementation((_req, _res, next) => next());
jest.spyOn(auth, 'requireProjectLeaderAccess').mockImplementation((_req, _res, next) => next());
jest.spyOn(auth, 'requireWorkshopInstructor').mockImplementation((_req, _res, next) => next());

jest.mock('../../src/models/News', () => ({
  find: jest.fn(),
  countDocuments: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  create: jest.fn(),
}));
jest.mock('../../src/models/NewsCategory', () => ({ findById: jest.fn() }));
jest.mock('../../src/models/NewsApplication', () => ({ countDocuments: jest.fn(), create: jest.fn() }));
jest.mock('../../src/models/Media', () => ({ create: jest.fn(), findByIdAndUpdate: jest.fn() }));
jest.mock('../../src/models/Workshop', () => ({ create: jest.fn(), findByIdAndUpdate: jest.fn() }));
jest.mock('../../src/models/Resource', () => ({
  create: jest.fn(),
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  RESOURCE_TYPES: ['link', 'image', 'video', 'document'],
  RESOURCE_CATEGORIES: ['drones', 'motors', 'robotics', 'electronics', 'programming', 'tools', 'other'],
}));
jest.mock('../../src/models/Project', () => ({
  findById: jest.fn(),
  findByIdAndUpdate: jest.fn(),
}));
jest.mock('../../src/models/Event', () => ({
  create: jest.fn(),
  findById: jest.fn(),
}));
jest.mock('../../src/models/ResearchArea', () => ({
  create: jest.fn(),
  findById: jest.fn(),
}));
jest.mock('../../src/models/Subrole', () => ({
  findById: jest.fn(),
}));
jest.mock('../../src/models/User', () => ({ findById: jest.fn() }));
jest.mock('../../src/services/emailService', () => ({
  sendEmail: jest.fn().mockResolvedValue(undefined),
  sendProjectCreatedNotification: jest.fn().mockResolvedValue(undefined),
  sendProjectStatusChangedEmail: jest.fn().mockResolvedValue(undefined),
  sendWorkshopRegistrationEmail: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  logError: jest.fn(),
}));

const newsRouter = require('../../src/routes/news');
const mediaRouter = require('../../src/routes/media');
const workshopsRouter = require('../../src/routes/workshops');
const resourcesRouter = require('../../src/routes/resources');
const projectsRouter = require('../../src/routes/projects');
const eventsRouter = require('../../src/routes/events');
const researchAreasRouter = require('../../src/routes/researchAreas');
const subrolesRouter = require('../../src/routes/subroles');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/news', newsRouter);
  app.use('/api/media', mediaRouter);
  app.use('/api/workshops', workshopsRouter);
  app.use('/api/resources', resourcesRouter);
  app.use('/api/projects', projectsRouter);
  app.use('/api/events', eventsRouter);
  app.use('/api/research-areas', researchAreasRouter);
  app.use('/api/subroles', subrolesRouter);
  app.use(errorHandler);
  return app;
}

function mockQueryChain(result) {
  return {
    limit: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    sort: jest.fn().mockResolvedValue(result),
    populate: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
  };
}

describe('SEC-07 (news visibility) & SEC-08 (mass assignment prevention)', () => {
  const userId = '507f1f77bcf86cd799439011';
  const attackerId = '507f1f77bcf86cd799439099';
  const itemId = '507f1f77bcf86cd799439022';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('SEC-07: News visibility filtering', () => {
    it('forces isPublished=true for unauthenticated and student callers even if isPublished=false is requested', async () => {
      News.find.mockReturnValue(mockQueryChain([]));
      News.countDocuments.mockResolvedValue(0);
      const app = createApp();

      const anonRes = await request(app).get('/api/news?isPublished=false');
      expect(anonRes.status).toBe(200);
      expect(News.find).toHaveBeenCalledWith({ isPublished: true });

      const studentRes = await request(app)
        .get('/api/news?isPublished=false')
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'student');
      expect(studentRes.status).toBe(200);
      expect(News.find).toHaveBeenLastCalledWith({ isPublished: true });
    });

    it('allows admins and mentors to query unpublished news', async () => {
      News.find.mockReturnValue(mockQueryChain([{ _id: itemId, isPublished: false }]));
      News.countDocuments.mockResolvedValue(1);
      const app = createApp();

      const adminRes = await request(app)
        .get('/api/news?isPublished=false')
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'admin');
      expect(adminRes.status).toBe(200);
      expect(News.find).toHaveBeenCalledWith({ isPublished: false });
    });

    it('hides unpublished news on GET /api/news/:id from public, while allowing admins', async () => {
      News.findById.mockResolvedValue({ _id: itemId, title: 'Draft', isPublished: false });
      const app = createApp();

      const anonRes = await request(app).get(`/api/news/${itemId}`);
      expect(anonRes.status).toBe(404);

      const adminRes = await request(app)
        .get(`/api/news/${itemId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'admin');
      expect(adminRes.status).toBe(200);
      expect(adminRes.body.data.item._id).toBe(itemId);
    });

    it('returns published news on public GET /api/news/:id', async () => {
      News.findById.mockResolvedValue({ _id: itemId, title: 'Published', isPublished: true });
      News.findByIdAndUpdate.mockResolvedValue({});

      const res = await request(createApp()).get(`/api/news/${itemId}`);
      expect(res.status).toBe(200);
      expect(res.body.data.item.title).toBe('Published');
    });
  });

  describe('SEC-08: Mass assignment prevention across 8 route modules', () => {
    it('media.js: strips uploadedBy and viewCount on POST and PUT', async () => {
      Media.create.mockResolvedValue({ _id: itemId, title: 'Photo' });
      Media.findByIdAndUpdate.mockResolvedValue({ _id: itemId, title: 'Photo Updated' });
      const app = createApp();

      await request(app)
        .post('/api/media')
        .set('Authorization', 'Bearer token')
        .send({
          title: 'Photo',
          fileUrl: 'https://example.com/a.jpg',
          fileType: 'image',
          uploadedBy: attackerId,
          viewCount: 9999,
        });
      expect(Media.create).toHaveBeenCalledWith(expect.objectContaining({
        title: 'Photo',
        uploadedBy: userId,
      }));
      expect(Media.create.mock.calls[0][0]).not.toHaveProperty('viewCount');

      await request(app)
        .put(`/api/media/${itemId}`)
        .set('Authorization', 'Bearer token')
        .send({ title: 'Photo Updated', uploadedBy: attackerId, viewCount: 9999 });
      expect(Media.findByIdAndUpdate).toHaveBeenCalledWith(
        itemId,
        { title: 'Photo Updated' },
        { new: true, runValidators: true }
      );
    });

    it('workshops.js: strips registrations and currentParticipants on POST and PUT', async () => {
      Workshop.create.mockResolvedValue({ _id: itemId, title: 'CAD Workshop' });
      Workshop.findByIdAndUpdate.mockResolvedValue({ _id: itemId, title: 'CAD Workshop v2' });
      const app = createApp();

      await request(app)
        .post('/api/workshops')
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'mentor')
        .send({
          title: 'CAD Workshop',
          description: 'Hands-on CAD workshop for robotics club members.',
          instructorId: userId,
          level: 'beginner',
          maxParticipants: 30,
          startDate: '2026-12-10T10:00:00Z',
          endDate: '2026-12-10T12:00:00Z',
          currentParticipants: 99,
          registrations: [{ userId: attackerId }],
        });
      expect(Workshop.create.mock.calls[0][0]).not.toHaveProperty('currentParticipants');
      expect(Workshop.create.mock.calls[0][0]).not.toHaveProperty('registrations');

      await request(app)
        .put(`/api/workshops/${itemId}`)
        .set('Authorization', 'Bearer token')
        .send({ title: 'CAD Workshop v2', currentParticipants: 50, registrations: [] });
      expect(Workshop.findByIdAndUpdate).toHaveBeenCalledWith(
        itemId,
        { title: 'CAD Workshop v2' },
        { new: true, runValidators: true }
      );
    });

    it('news.js: strips viewCount and application.status on create and update', async () => {
      User.findById.mockResolvedValue({ _id: userId });
      NewsCategory.findById.mockResolvedValue({ _id: itemId });
      News.create.mockResolvedValue({ _id: itemId, title: 'Club Update' });
      News.findById.mockResolvedValue({ _id: itemId, publishedAt: null });
      News.findByIdAndUpdate.mockResolvedValue({ _id: itemId, title: 'Club Update v2' });
      const app = createApp();

      await request(app)
        .post('/api/news/admin')
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'admin')
        .send({
          title: 'Club Update',
          content: 'Long enough news content for validation checks.',
          authorId: userId,
          viewCount: 5000,
          application: { isEnabled: true, status: 'active', type: 'workshop' },
        });
      expect(News.create.mock.calls[0][0]).not.toHaveProperty('viewCount');
      expect(News.create.mock.calls[0][0].application).not.toHaveProperty('status');

      await request(app)
        .put(`/api/news/${itemId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'mentor')
        .send({ title: 'Club Update v2', viewCount: 5000, application: { isEnabled: true } });
      expect(News.findByIdAndUpdate).toHaveBeenCalledWith(
        itemId,
        { title: 'Club Update v2' },
        { new: true, runValidators: true }
      );
    });

    it('resources.js: protects createdBy on PUT and derives it from req.user on POST', async () => {
      Resource.create.mockResolvedValue({ _id: itemId });
      Resource.findById.mockReturnValue(mockQueryChain({ _id: itemId, title: 'Manual' }));
      Resource.findByIdAndUpdate.mockReturnValue(mockQueryChain({ _id: itemId, title: 'Manual v2' }));
      const app = createApp();

      await request(app)
        .post('/api/resources')
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'mentor')
        .send({
          title: 'Manual',
          resourceType: 'link',
          externalUrl: 'https://example.com/manual',
          createdBy: attackerId,
        });
      expect(Resource.create).toHaveBeenCalledWith(expect.objectContaining({ createdBy: userId }));

      await request(app)
        .put(`/api/resources/${itemId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'mentor')
        .send({ title: 'Manual v2', createdBy: attackerId });
      expect(Resource.findByIdAndUpdate).toHaveBeenCalledWith(
        itemId,
        { title: 'Manual v2' },
        { new: true, runValidators: true }
      );
    });

    it('projects.js: strips sourceProjectRequestId, viewCount, teamMembers, and milestones on PUT', async () => {
      Project.findById.mockResolvedValue({ _id: itemId, status: 'upcoming', teamLeaderId: userId });
      Project.findByIdAndUpdate.mockReturnValue(mockQueryChain({ _id: itemId, title: 'Rover v2' }));

      const res = await request(createApp())
        .put(`/api/projects/${itemId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'admin')
        .send({
          title: 'Rover v2',
          sourceProjectRequestId: attackerId,
          viewCount: 999,
          teamMembers: [{ userId: attackerId }],
          milestones: [{ title: 'Fake' }],
        });

      expect(res.status).toBe(200);
      expect(Project.findByIdAndUpdate).toHaveBeenCalledWith(
        new mongoose.Types.ObjectId(itemId),
        { title: 'Rover v2' },
        { new: true, runValidators: true }
      );
    });

    it('events.js: strips registrations and currentRegistrations on POST and PUT', async () => {
      const eventDoc = {
        _id: itemId,
        title: 'Hackathon',
        startDate: new Date('2026-12-10T10:00:00Z'),
        endDate: new Date('2026-12-11T10:00:00Z'),
        toObject: () => ({ _id: itemId, title: 'Hackathon' }),
        save: jest.fn().mockResolvedValue(undefined),
        set: jest.fn(),
      };
      Event.create.mockResolvedValue(eventDoc);
      Event.findById.mockResolvedValue(eventDoc);
      const app = createApp();

      await request(app)
        .post('/api/events')
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'mentor')
        .send({
          title: 'Hackathon',
          description: 'Annual robotics club hackathon event.',
          type: 'competition',
          startDate: '2026-12-10T10:00:00Z',
          endDate: '2026-12-11T10:00:00Z',
          registrations: [{ userId: attackerId }],
          currentRegistrations: 100,
        });
      expect(Event.create.mock.calls[0][0]).not.toHaveProperty('registrations');
      expect(Event.create.mock.calls[0][0]).not.toHaveProperty('currentRegistrations');

      await request(app)
        .put(`/api/events/${itemId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'mentor')
        .send({
          title: 'Hackathon v2',
          registrations: [{ userId: attackerId }],
          currentRegistrations: 999,
        });
      expect(eventDoc.registrations).toBeUndefined();
      expect(eventDoc.currentRegistrations).toBeUndefined();
    });

    it('researchAreas.js: protects createdBy, lastUpdatedBy, and memberCount on POST and PUT', async () => {
      const raDoc = {
        _id: itemId,
        name: 'Autonomous Drones',
        studentIds: [],
        calculateMemberCount: jest.fn().mockResolvedValue(0),
        save: jest.fn().mockResolvedValue(undefined),
        set: jest.fn(),
        toObject: () => ({ _id: itemId, name: 'Autonomous Drones', studentIds: [] }),
      };
      ResearchArea.create.mockResolvedValue(raDoc);
      ResearchArea.findById.mockReturnValue(mockQueryChain(raDoc));
      const app = createApp();

      await request(app)
        .post('/api/research-areas')
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'mentor')
        .send({
          name: 'Autonomous Drones',
          description: 'Research on autonomous indoor drones and SLAM.',
          category: 'Drones',
          createdBy: attackerId,
          memberCount: 500,
        });
      expect(ResearchArea.create.mock.calls[0][0].createdBy).toBe(userId);
      expect(ResearchArea.create.mock.calls[0][0]).not.toHaveProperty('memberCount');

      await request(app)
        .put(`/api/research-areas/${itemId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'mentor')
        .send({
          name: 'Autonomous Drones v2',
          createdBy: attackerId,
          memberCount: 500,
        });
      expect(raDoc.createdBy).toBeUndefined();
      expect(raDoc.memberCount).toBeUndefined();
      expect(raDoc.lastUpdatedBy).toBe(userId);
    });

    it('subroles.js: protects immutable name and createdBy on PUT', async () => {
      const subroleDoc = {
        _id: itemId,
        name: 'inventory_manager',
        displayName: 'Inventory Manager',
        save: jest.fn().mockResolvedValue(undefined),
        populate: jest.fn().mockResolvedValue(undefined),
      };
      Subrole.findById.mockResolvedValue(subroleDoc);

      const res = await request(createApp())
        .put(`/api/subroles/${itemId}`)
        .set('Authorization', 'Bearer token')
        .set('x-test-role', 'admin')
        .send({
          name: 'hijacked_name',
          displayName: 'Lead Inventory Manager',
          createdBy: attackerId,
        });

      expect(res.status).toBe(200);
      expect(subroleDoc.name).toBe('inventory_manager');
      expect(subroleDoc.displayName).toBe('Lead Inventory Manager');
      expect(subroleDoc.createdBy).toBeUndefined();
      expect(subroleDoc.lastModifiedBy).toBe(userId);
    });
  });
});
