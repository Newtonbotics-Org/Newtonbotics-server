const express = require('express');
const request = require('supertest');
const {
  parseMonthYear,
  getMonthDateRange,
  buildMonthlyNewsletterContent,
} = require('../../src/utils/monthlyNewsletter');

jest.mock('../../src/middleware/auth', () => {
  const actual = jest.requireActual('../../src/middleware/auth');
  return {
    ...actual,
    verifyToken: (req, res, next) => {
      if (!req.headers.authorization) {
        return res.status(401).json({ success: false, message: 'Access token required' });
      }
      const role = req.headers['x-test-role'] || 'team_member';
      const subroles = String(req.headers['x-test-subroles'] || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      req.user = {
        id: '507f1f77bcf86cd799439011',
        _id: '507f1f77bcf86cd799439011',
        role,
        subroles,
        permissions: role === 'admin' ? ['system:admin'] : [],
      };
      next();
    },
  };
});

jest.mock('../../src/models/NewsletterSubscription', () => ({}));
jest.mock('../../src/services/emailService', () => ({
  sendNewsletterCampaign: jest.fn(),
  sendTestNewsletter: jest.fn(),
}));

const mockNewsFind = jest.fn();
jest.mock('../../src/models/News', () => ({
  find: (...args) => mockNewsFind(...args),
}));

const mockCampaignFindOne = jest.fn();
const mockCampaignCreate = jest.fn();
const mockCampaignFindByIdAndUpdate = jest.fn();
jest.mock('../../src/models/NewsletterCampaign', () => ({
  findOne: (...args) => mockCampaignFindOne(...args),
  create: (...args) => mockCampaignCreate(...args),
  findByIdAndUpdate: (...args) => mockCampaignFindByIdAndUpdate(...args),
}));

const newsletterRouter = require('../../src/routes/newsletter');
const { errorHandler } = require('../../src/middleware/errorHandler');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/newsletter', newsletterRouter);
  app.use(errorHandler);
  return app;
}

function mockNewsQueryResult(articles) {
  const chain = {
    populate: () => chain,
    sort: () => chain,
    lean: async () => articles,
  };
  mockNewsFind.mockReturnValueOnce(chain);
}

function mockCampaignFindOneResult(campaign) {
  const chain = {
    sort: () => chain,
    lean: async () => campaign,
  };
  mockCampaignFindOne.mockReturnValueOnce(chain);
}

describe('Monthly Newsletter Generation & Endpoints', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('parseMonthYear validates integer month (1-12) and year (2000-2100)', () => {
    expect(parseMonthYear(12, 2026)).toEqual({ valid: true, month: 12, year: 2026 });
    expect(parseMonthYear(0, 2026).valid).toBe(false);
    expect(parseMonthYear(13, 2026).valid).toBe(false);
    expect(parseMonthYear(5, 1999).valid).toBe(false);
    expect(parseMonthYear('abc', 2026).valid).toBe(false);
  });

  test('getMonthDateRange computes exact UTC calendar month bounds', () => {
    const { start, end } = getMonthDateRange(2, 2026);
    expect(start.toISOString()).toBe('2026-02-01T00:00:00.000Z');
    expect(end.toISOString()).toBe('2026-03-01T00:00:00.000Z');
  });

  test('buildMonthlyNewsletterContent preserves article data, images, and links without inventing content', () => {
    const built = buildMonthlyNewsletterContent({
      month: 11,
      year: 2026,
      frontendBaseUrl: 'https://newtonbotics.org',
      articles: [
        {
          _id: 'news123',
          title: 'Rover Team Wins Nationals',
          excerpt: 'Our rover placed 1st in autonomous navigation.',
          content: 'Full story body',
          featuredImageUrl: 'https://cdn.example.com/rover.jpg',
          publishedAt: '2026-11-14T10:00:00.000Z',
          categoryId: { name: 'Competitions' },
          tags: ['rover'],
        },
      ],
    });

    expect(built.monthKey).toBe('2026-11');
    expect(built.monthLabel).toBe('November 2026');
    expect(built.title).toContain('November 2026');
    expect(built.template).toBe('news');
    expect(built.articles).toHaveLength(1);
    expect(built.articles[0].url).toBe('https://newtonbotics.org/news/news123');
    expect(built.content).toContain('Rover Team Wins Nationals');
    expect(built.content).toContain('Our rover placed 1st in autonomous navigation.');
    expect(built.content).toContain('https://cdn.example.com/rover.jpg');
    expect(built.content).toContain('https://newtonbotics.org/news/news123');
  });

  test('monthly-preview allows social_media_manager and returns preview for published news', async () => {
    mockNewsQueryResult([
      {
        _id: 'a1',
        title: 'Drone Workshop Recap',
        excerpt: '40 students built quadcopters.',
        publishedAt: '2026-12-03T12:00:00.000Z',
        tags: ['workshop'],
      },
    ]);
    mockCampaignFindOneResult(null);

    const app = createApp();
    const res = await request(app)
      .post('/api/newsletter/admin/campaigns/monthly-preview')
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'team_member')
      .set('x-test-subroles', 'social_media_manager')
      .send({ month: 12, year: 2026 });

    expect(res.status).toBe(200);
    expect(res.body.data.hasArticles).toBe(true);
    expect(res.body.data.monthKey).toBe('2026-12');
    expect(res.body.data.articles).toHaveLength(1);
    expect(res.body.data.preview.title).toContain('December 2026');
    expect(res.body.data.preview.content).toContain('Drone Workshop Recap');
  });

  test('monthly-preview handles empty months gracefully without generating a newsletter', async () => {
    mockNewsQueryResult([]);
    mockCampaignFindOneResult(null);

    const app = createApp();
    const res = await request(app)
      .post('/api/newsletter/admin/campaigns/monthly-preview')
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'admin')
      .send({ month: 1, year: 2025 });

    expect(res.status).toBe(200);
    expect(res.body.data.hasArticles).toBe(false);
    expect(res.body.data.preview).toBeNull();
    expect(res.body.data.articles).toEqual([]);
  });

  test('monthly-preview rejects unauthorized roles (finance_manager) and invalid month/year', async () => {
    const app = createApp();

    const denied = await request(app)
      .post('/api/newsletter/admin/campaigns/monthly-preview')
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'team_member')
      .set('x-test-subroles', 'finance_manager')
      .send({ month: 12, year: 2026 });
    expect(denied.status).toBe(403);

    const invalid = await request(app)
      .post('/api/newsletter/admin/campaigns/monthly-preview')
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'admin')
      .send({ month: 13, year: 2026 });
    expect(invalid.status).toBe(400);
  });

  test('monthly-draft saves a draft campaign and blocks duplicate months unless regenerate=true', async () => {
    const app = createApp();

    // 1. First creation succeeds as draft
    mockNewsQueryResult([
      { _id: 'a1', title: 'December News', excerpt: 'Summary', publishedAt: '2026-12-05T00:00:00.000Z' },
    ]);
    mockCampaignFindOneResult(null);
    const createdDoc = {
      _id: 'camp1',
      title: 'NewtonBotics Monthly Newsletter — December 2026',
      status: 'draft',
      sendStats: { totalRecipients: 0 },
      getRecipientCount: jest.fn(async () => 12),
      save: jest.fn(async () => {}),
    };
    mockCampaignCreate.mockResolvedValueOnce(createdDoc);

    const createRes = await request(app)
      .post('/api/newsletter/admin/campaigns/monthly-draft')
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'team_member')
      .set('x-test-subroles', 'social_media_manager')
      .send({ month: 12, year: 2026 });

    expect(createRes.status).toBe(201);
    expect(mockCampaignCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'draft',
        template: 'news',
        metadata: expect.objectContaining({ monthlyKey: '2026-12', month: 12, year: 2026 }),
      })
    );

    // 2. Duplicate without regenerate=true returns 409
    mockNewsQueryResult([
      { _id: 'a1', title: 'December News', excerpt: 'Summary', publishedAt: '2026-12-05T00:00:00.000Z' },
    ]);
    mockCampaignFindOneResult({
      _id: 'camp1',
      title: 'NewtonBotics Monthly Newsletter — December 2026',
      status: 'draft',
    });

    const dupRes = await request(app)
      .post('/api/newsletter/admin/campaigns/monthly-draft')
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'admin')
      .send({ month: 12, year: 2026 });

    expect(dupRes.status).toBe(409);
    expect(dupRes.body.data.existingCampaign._id).toBe('camp1');

    // 3. Duplicate with regenerate=true updates existing draft
    mockNewsQueryResult([
      { _id: 'a1', title: 'December News', excerpt: 'Summary', publishedAt: '2026-12-05T00:00:00.000Z' },
    ]);
    mockCampaignFindOneResult({
      _id: 'camp1',
      title: 'NewtonBotics Monthly Newsletter — December 2026',
      status: 'draft',
    });
    mockCampaignFindByIdAndUpdate.mockResolvedValueOnce({
      _id: 'camp1',
      status: 'draft',
      title: 'NewtonBotics Monthly Newsletter — December 2026',
    });

    const regenRes = await request(app)
      .post('/api/newsletter/admin/campaigns/monthly-draft')
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'admin')
      .send({ month: 12, year: 2026, regenerate: true });

    expect(regenRes.status).toBe(200);
    expect(mockCampaignFindByIdAndUpdate).toHaveBeenCalled();
  });
});
