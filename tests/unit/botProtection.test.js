const express = require('express');
const request = require('supertest');
const { errorHandler } = require('../../src/middleware/errorHandler');
const { clearConsumedTokensForTest } = require('../../src/utils/turnstile');

const mockContactSave = jest.fn();
const mockContactFindOne = jest.fn();

jest.mock('../../src/models/ContactSubmission', () => {
  const Ctor = jest.fn().mockImplementation((doc) => ({
    ...doc,
    _id: 'contact-1',
    createdAt: new Date(),
    save: mockContactSave,
  }));
  Ctor.findOne = mockContactFindOne;
  return Ctor;
});

const mockSendAck = jest.fn(async () => ({ sent: true }));
const mockSendAdmin = jest.fn(async () => ({ sent: true }));

jest.mock('../../src/services/emailService', () => ({
  sendContactAcknowledgement: (...args) => mockSendAck(...args),
  sendContactNotificationToAdmin: (...args) => mockSendAdmin(...args),
  sendNewsletterCampaign: jest.fn(),
  sendTestNewsletter: jest.fn(),
}));

const mockSubFindOne = jest.fn(async () => null);
const mockSubCreate = jest.fn(async (doc) => ({ _id: 'sub-1', ...doc }));
jest.mock('../../src/models/NewsletterSubscription', () => ({
  findOne: (...args) => mockSubFindOne(...args),
  create: (...args) => mockSubCreate(...args),
}));

jest.mock('../../src/models/NewsletterCampaign', () => ({}));
jest.mock('../../src/models/News', () => ({}));

const contactRouter = require('../../src/routes/contact');
const newsletterRouter = require('../../src/routes/newsletter');

function buildApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/contact', contactRouter);
  app.use('/api/newsletter', newsletterRouter);
  app.use(errorHandler);
  return app;
}

describe('Bot protection and spam prevention', () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    clearConsumedTokensForTest();
    mockContactSave.mockResolvedValue(undefined);
    mockContactFindOne.mockResolvedValue(null);
    process.env.NODE_ENV = 'test';
    process.env.TURNSTILE_SECRET_KEY = 'test-turnstile-secret';
    delete process.env.TEST_BOT_RATE_LIMIT;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    global.fetch = originalFetch;
  });

  test('accepts legitimate contact submission with valid Turnstile token and empty honeypot', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ success: true }),
    }));

    const res = await request(buildApp())
      .post('/api/contact/submit')
      .set('cf-connecting-ip', '203.0.113.1')
      .send({
        name: 'Aarush Gupta',
        email: 'aarush.legit@gmail.com',
        subject: 'Workshop question',
        message: 'Hello, when is the next robotics workshop?',
        honeypot: '',
        turnstileToken: 'valid-token-1',
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(mockContactSave).toHaveBeenCalledTimes(1);
    expect(mockSendAck).toHaveBeenCalledTimes(1);
    expect(mockSendAdmin).toHaveBeenCalledTimes(1);
  });

  test('rejects bot request with missing Turnstile token without DB write or email', async () => {
    const res = await request(buildApp())
      .post('/api/contact/submit')
      .send({
        name: 'Bot User',
        email: 'bot@example.com',
        subject: 'Buy SEO',
        message: 'Spam message content here',
      });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(mockContactSave).not.toHaveBeenCalled();
    expect(mockSendAck).not.toHaveBeenCalled();
    expect(mockSendAdmin).not.toHaveBeenCalled();
  });

  test('rejects invalid or expired Turnstile token', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ success: false, 'error-codes': ['timeout-or-duplicate'] }),
    }));

    const res = await request(buildApp())
      .post('/api/contact/submit')
      .send({
        name: 'Bot User',
        email: 'bot@example.com',
        subject: 'Expired token',
        message: 'Trying to reuse an expired token',
        turnstileToken: 'expired-token-1',
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('TURNSTILE_FAILED');
    expect(mockContactSave).not.toHaveBeenCalled();
    expect(mockSendAck).not.toHaveBeenCalled();
  });

  test('rejects replayed Turnstile token without re-saving or re-sending email', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ success: true }),
    }));

    const app = buildApp();
    const first = await request(app)
      .post('/api/contact/submit')
      .send({
        name: 'User One',
        email: 'user1@gmail.com',
        subject: 'First message',
        message: 'Valid first message content.',
        turnstileToken: 'single-use-token-xyz',
      });
    expect(first.status).toBe(201);

    const replay = await request(app)
      .post('/api/contact/submit')
      .send({
        name: 'User Two',
        email: 'user2@gmail.com',
        subject: 'Replayed message',
        message: 'Trying to replay the same token.',
        turnstileToken: 'single-use-token-xyz',
      });

    expect(replay.status).toBe(400);
    expect(replay.body.code).toBe('TURNSTILE_REPLAYED');
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(mockContactSave).toHaveBeenCalledTimes(1);
  });

  test('rejects honeypot-populated spam immediately', async () => {
    global.fetch = jest.fn();

    const res = await request(buildApp())
      .post('/api/contact/submit')
      .send({
        name: 'Spammer',
        email: 'spam@example.com',
        subject: 'Spam',
        message: 'Automated spam submission',
        honeypot: 'http://spam-site.example',
        turnstileToken: 'valid-token-2',
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('BOT_DETECTED');
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockContactSave).not.toHaveBeenCalled();
    expect(mockSendAck).not.toHaveBeenCalled();
  });

  test('fails closed with 503 in production when TURNSTILE_SECRET_KEY is missing', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.TURNSTILE_SECRET_KEY;

    const res = await request(buildApp())
      .post('/api/contact/submit')
      .send({
        name: 'Aarush',
        email: 'aarush@gmail.com',
        subject: 'Hello',
        message: 'Testing production fail-closed check.',
        turnstileToken: 'any-token',
      });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('BOT_PROTECTION_UNAVAILABLE');
    expect(mockContactSave).not.toHaveBeenCalled();
  });

  test('blocks duplicate contact submissions with 409 before DB write or Brevo email', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ success: true }),
    }));

    const app = buildApp();
    const payload = {
      name: 'Duplicate Tester',
      email: 'dup.tester@gmail.com',
      subject: 'Same Subject',
      message: 'Exact same message body sent twice.',
    };

    const first = await request(app)
      .post('/api/contact/submit')
      .send({ ...payload, turnstileToken: 'dup-token-1' });
    expect(first.status).toBe(201);

    const second = await request(app)
      .post('/api/contact/submit')
      .send({ ...payload, turnstileToken: 'dup-token-2' });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('DUPLICATE_SUBMISSION');
    expect(mockContactSave).toHaveBeenCalledTimes(1);
    expect(mockSendAck).toHaveBeenCalledTimes(1);
  });

  test('enforces endpoint rate limiting per cf-connecting-ip when trusted and sets Retry-After', async () => {
    process.env.TEST_BOT_RATE_LIMIT = 'true';
    process.env.TRUST_CLOUDFLARE_IP_HEADER = 'true';
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ success: true }),
    }));

    const app = buildApp();
    for (let i = 0; i < 5; i += 1) {
      const res = await request(app)
        .post('/api/contact/submit')
        .set('cf-connecting-ip', '198.51.100.42')
        .send({
          name: `User ${i}`,
          email: 'shared.student@gmail.com',
          subject: `Subject ${i}`,
          message: `Unique message body number ${i} for rate limit test.`,
          turnstileToken: `rl-token-${i}`,
        });
      expect(res.status).toBe(201);
    }

    const blocked = await request(app)
      .post('/api/contact/submit')
      .set('cf-connecting-ip', '198.51.100.42')
      .send({
        name: 'User 6',
        email: 'shared.student@gmail.com',
        subject: 'Subject 6',
        message: 'Sixth message should be rate limited.',
        turnstileToken: 'rl-token-6',
      });
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
    expect(blocked.body.code).toBe('RATE_LIMIT_EXCEEDED');
    expect(blocked.body.retryAfterSeconds).toBeGreaterThan(0);

    const otherIp = await request(app)
      .post('/api/contact/submit')
      .set('cf-connecting-ip', '198.51.100.99')
      .send({
        name: 'Other User',
        email: 'other@gmail.com',
        subject: 'Other Subject',
        message: 'Different IP should still succeed.',
        turnstileToken: 'rl-token-other',
      });
    expect(otherIp.status).toBe(201);
  });

  test('ignores spoofed cf-connecting-ip when TRUST_CLOUDFLARE_IP_HEADER is not enabled', () => {
    delete process.env.TRUST_CLOUDFLARE_IP_HEADER;
    const { getClientIp } = require('../../src/utils/turnstile');
    const ip = getClientIp({
      ip: '192.0.2.50',
      headers: { 'cf-connecting-ip': '203.0.113.250', 'x-forwarded-for': '198.51.100.1' },
    });
    expect(ip).toBe('192.0.2.50');
  });

  test('emailService retries transient Brevo 503, skips duplicate cooldown, and does not retry 400', async () => {
    const emailService = jest.requireActual('../../src/services/emailService');
    process.env.BREVO_API_KEY = 'secret-brevo-key-do-not-log';

    let calls = 0;
    global.fetch = jest.fn(async () => {
      calls += 1;
      if (calls < 3) {
        return { ok: false, status: 503, statusText: 'Service Unavailable', json: async () => ({ message: 'Temp error' }) };
      }
      return { ok: true, status: 201, json: async () => ({ messageId: 'ok-after-retry' }) };
    });

    const retried = await emailService.sendEmail({
      to: 'student@gmail.com',
      subject: 'Retry test',
      text: 'Body',
      dedupKey: 'retry-dedup-key',
      cooldownMs: 60000,
    });
    expect(retried.sent).toBe(true);
    expect(calls).toBe(3);

    const suppressed = await emailService.sendEmail({
      to: 'student@gmail.com',
      subject: 'Retry test',
      text: 'Body',
      dedupKey: 'retry-dedup-key',
      cooldownMs: 60000,
    });
    expect(suppressed.skipped).toBe(true);
    expect(suppressed.reason).toBe('cooldown');
    expect(calls).toBe(3);

    global.fetch = jest.fn(async () => ({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      json: async () => ({ message: 'Invalid sender' }),
    }));
    await expect(
      emailService.sendEmail({ to: 'bad@gmail.com', subject: 'No retry', text: 'Body' })
    ).rejects.toMatchObject({ code: 'EMAIL_SEND_FAILED', deliveryOutcome: 'failed' });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('newsletter subscribe rejects bots missing Turnstile or triggering honeypot', async () => {
    const app = buildApp();

    const missingToken = await request(app)
      .post('/api/newsletter/subscribe')
      .send({ email: 'bot@example.com' });
    expect(missingToken.status).toBe(400);
    expect(mockSubCreate).not.toHaveBeenCalled();

    const honeypotHit = await request(app)
      .post('/api/newsletter/subscribe')
      .send({ email: 'bot@example.com', honeypot: 'spam', turnstileToken: 'tok-1' });
    expect(honeypotHit.status).toBe(400);
    expect(mockSubCreate).not.toHaveBeenCalled();
  });
});
