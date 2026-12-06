const express = require('express');
const request = require('supertest');
const { errorHandler } = require('../../src/middleware/errorHandler');
const auth = require('../../src/middleware/auth');
const NewsletterSubscription = require('../../src/models/NewsletterSubscription');
const NewsletterCampaign = require('../../src/models/NewsletterCampaign');

const mockFetch = jest.fn();
global.fetch = mockFetch;

const adminId = '507f1f77bcf86cd799439011';
const campaignId = '507f1f77bcf86cd799439022';

jest.spyOn(auth, 'verifyToken').mockImplementation((req, res, next) => {
  if (!req.headers.authorization) {
    return res.status(401).json({ success: false, error: { message: 'Authentication required' } });
  }
  req.user = {
    id: adminId,
    role: req.headers['x-test-role'] || 'admin',
    email: 'admin@example.com',
    permissions: [],
  };
  next();
});

jest.mock('../../src/models/NewsletterSubscription', () => ({
  findOne: jest.fn(),
  create: jest.fn(),
}));

jest.mock('../../src/models/NewsletterCampaign', () => ({
  findById: jest.fn(),
  findOneAndUpdate: jest.fn(),
}));

jest.mock('../../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  logError: jest.fn(),
}));

const newsletterRouter = require('../../src/routes/newsletter');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/newsletter', newsletterRouter);
  app.use(errorHandler);
  return app;
}

describe('INC-06: Newsletter sending and serverless reliability', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.BREVO_API_KEY = 'test-brevo-key';
  });

  it('rejects invalid subscriber email and handles unsubscribe via body or query', async () => {
    const app = createApp();
    const badRes = await request(app)
      .post('/api/newsletter/subscribe')
      .send({ email: 'not-an-email' });
    expect(badRes.status).toBe(400);

    const subDoc = {
      email: 'alice@example.com',
      isActive: true,
      save: jest.fn().mockResolvedValue(undefined),
    };
    NewsletterSubscription.findOne.mockResolvedValue(subDoc);

    const unsubRes = await request(app)
      .post('/api/newsletter/unsubscribe?email=alice@example.com');
    expect(unsubRes.status).toBe(200);
    expect(subDoc.isActive).toBe(false);
    expect(subDoc.unsubscribedAt).toBeInstanceOf(Date);
    expect(subDoc.save).toHaveBeenCalled();

    // Direct browser GET unsubscribe link compatibility
    const getHtmlRes = await request(app)
      .get('/api/newsletter/unsubscribe?email=alice@example.com')
      .set('Accept', 'text/html');
    expect(getHtmlRes.status).toBe(200);
    expect(getHtmlRes.headers['content-type']).toMatch(/text\/html/);
    expect(getHtmlRes.text).toContain('alice@example.com');
  });

  it('recovers stale sending campaigns via POST /recover while rejecting active leases', async () => {
    const app = createApp();
    NewsletterCampaign.findById.mockResolvedValue({
      _id: campaignId,
      status: 'sending',
      metadata: new Map([['sendingStartedAt', new Date().toISOString()]]),
      save: jest.fn().mockResolvedValue(undefined),
    });

    const activeRes = await request(app)
      .post(`/api/newsletter/admin/campaigns/${campaignId}/recover`)
      .set('Authorization', 'Bearer token')
      .send({});
    expect(activeRes.status).toBe(409);

    const staleDoc = {
      _id: campaignId,
      status: 'sending',
      metadata: new Map([['sendingStartedAt', new Date(Date.now() - 10 * 60 * 1000).toISOString()]]),
      save: jest.fn().mockResolvedValue(undefined),
    };
    NewsletterCampaign.findById.mockResolvedValue(staleDoc);

    const staleRes = await request(app)
      .post(`/api/newsletter/admin/campaigns/${campaignId}/recover`)
      .set('Authorization', 'Bearer token')
      .send({});
    expect(staleRes.status).toBe(200);
    expect(staleDoc.status).toBe('draft');
    expect(staleDoc.metadata.get('requiresManualReview')).toBe(true);
  });

  it('prevents duplicate sends when campaign is already sending (409) or sent (400), and supports Idempotency-Key', async () => {
    const app = createApp();

    NewsletterCampaign.findOneAndUpdate.mockResolvedValue(null);
    NewsletterCampaign.findById.mockResolvedValue({ _id: campaignId, status: 'sending' });
    const sendingRes = await request(app)
      .post(`/api/newsletter/admin/campaigns/${campaignId}/send`)
      .set('Authorization', 'Bearer token');
    expect(sendingRes.status).toBe(409);

    NewsletterCampaign.findById.mockResolvedValue({
      _id: campaignId,
      status: 'sent',
      sendStats: { totalRecipients: 2, sentCount: 2, failedCount: 0 },
      metadata: new Map([['sendIdempotencyKey', 'idem-key-1']]),
    });
    const idemRes = await request(app)
      .post(`/api/newsletter/admin/campaigns/${campaignId}/send`)
      .set('Authorization', 'Bearer token')
      .set('Idempotency-Key', 'idem-key-1');
    expect(idemRes.status).toBe(200);
    expect(idemRes.body.data.idempotent).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('handles partial provider failures synchronously without failing other recipients', async () => {
    const recipients = [
      { email: 'ok@example.com', firstName: '<script>A</script>', lastName: 'One' },
      { email: 'fail@example.com', firstName: 'B', lastName: 'Two' },
    ];
    const campaignDoc = {
      _id: campaignId,
      title: 'Spring Newsletter',
      subject: 'Hello {{firstName}}',
      content: '<p>Hi {{firstName}} {{lastName}}</p>',
      template: 'default',
      status: 'sending',
      sendStats: { totalRecipients: 0, sentCount: 0, failedCount: 0 },
      metadata: new Map(),
      getRecipients: jest.fn().mockResolvedValue(recipients),
      save: jest.fn().mockResolvedValue(undefined),
    };
    NewsletterCampaign.findOneAndUpdate.mockResolvedValue(campaignDoc);
    mockFetch
      .mockResolvedValueOnce({ ok: true, json: async () => ({ messageId: 'msg-1' }) })
      .mockResolvedValueOnce({ ok: false, status: 502, text: async () => 'Brevo 502 temporary error' });

    const res = await request(createApp())
      .post(`/api/newsletter/admin/campaigns/${campaignId}/send`)
      .set('Authorization', 'Bearer token')
      .set('Idempotency-Key', 'idem-partial');

    expect(res.status).toBe(200);
    expect(res.body.data.sentCount).toBe(1);
    expect(res.body.data.failedCount).toBe(0);
    expect(res.body.data.uncertainCount).toBe(1);
    expect(res.body.data.partialFailure).toBe(true);
    expect(campaignDoc.status).toBe('sent');
    expect(campaignDoc.metadata.get('sendIdempotencyKey')).toBe('idem-partial');
    expect(campaignDoc.metadata.get('uncertainEmails')).toEqual(['fail@example.com']);
    expect(campaignDoc.metadata.get('requiresManualReview')).toBe(true);
    expect(campaignDoc.metadata.get('deliveryErrors')).toHaveLength(1);
    expect(campaignDoc.metadata.get('deliveryErrors')[0].email).toBe('fail@example.com');
    expect(campaignDoc.metadata.get('deliveryErrors')[0].outcome).toBe('uncertain');
    // Verify HTML-escaping of interpolated subscriber name and generated unsubscribe link
    const firstPayload = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(firstPayload.htmlContent).toContain('&lt;script&gt;A&lt;/script&gt;');
    expect(firstPayload.htmlContent).toContain('/newsletter/unsubscribe?email=ok%40example.com');
  });

  it('excludes already delivered and uncertain recipients when retrying a recovered campaign', async () => {
    const recipients = [
      { email: 'delivered@example.com', firstName: 'D', lastName: 'One' },
      { email: 'uncertain@example.com', firstName: 'U', lastName: 'Two' },
      { email: 'pending@example.com', firstName: 'P', lastName: 'Three' },
    ];
    const campaignDoc = {
      _id: campaignId,
      title: 'Recovered Campaign',
      subject: 'Updates',
      content: '<p>News</p>',
      template: 'default',
      status: 'sending',
      sendStats: { totalRecipients: 3, sentCount: 1, failedCount: 0 },
      metadata: new Map([
        ['deliveredEmails', ['delivered@example.com']],
        ['uncertainEmails', ['uncertain@example.com']],
      ]),
      getRecipients: jest.fn().mockResolvedValue(recipients),
      save: jest.fn().mockResolvedValue(undefined),
    };
    NewsletterCampaign.findOneAndUpdate.mockResolvedValue(campaignDoc);
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ messageId: 'msg-3' }) });

    const res = await request(createApp())
      .post(`/api/newsletter/admin/campaigns/${campaignId}/send`)
      .set('Authorization', 'Bearer token')
      .set('Idempotency-Key', 'idem-retry-2');

    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const sentPayload = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(sentPayload.to[0].email).toBe('pending@example.com');
    expect(res.body.data.sentCount).toBe(2);
    expect(res.body.data.uncertainCount).toBe(1);
  });

  it('reverts campaign to draft and returns 502 when all recipients fail', async () => {
    const recipients = [{ email: 'fail@example.com', firstName: 'B', lastName: 'Two' }];
    const campaignDoc = {
      _id: campaignId,
      title: 'Spring Newsletter',
      subject: 'Updates',
      content: '<p>News</p>',
      template: 'default',
      status: 'sending',
      sendStats: { totalRecipients: 0, sentCount: 0, failedCount: 0 },
      metadata: new Map(),
      getRecipients: jest.fn().mockResolvedValue(recipients),
      save: jest.fn().mockResolvedValue(undefined),
    };
    NewsletterCampaign.findOneAndUpdate.mockResolvedValue(campaignDoc);
    mockFetch.mockRejectedValue(new Error('Brevo connection refused'));

    const res = await request(createApp())
      .post(`/api/newsletter/admin/campaigns/${campaignId}/send`)
      .set('Authorization', 'Bearer token');

    expect(res.status).toBe(502);
    expect(campaignDoc.status).toBe('draft');
    expect(res.body.data.uncertainCount).toBe(1);
  });
});
