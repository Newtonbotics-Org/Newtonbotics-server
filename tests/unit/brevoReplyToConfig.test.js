describe('Brevo sender, Reply-To, and sanitized club notification configuration', () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.resetModules();
    process.env = { ...originalEnv };
    process.env.BREVO_API_KEY = 'test-brevo-key';
    delete process.env.EMAIL_FROM;
    delete process.env.EMAIL_FROM_NAME;
    delete process.env.EMAIL_REPLY_TO;
    delete process.env.EMAIL_REPLY_TO_NAME;
    delete process.env.OUTGOING_EMAIL_NOTIFY_ENABLED;
    delete process.env.ADMIN_NOTIFY_EMAIL;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    global.fetch = originalFetch;
  });

  test('defaults sender and replyTo to robotics.club@rishihood.edu.in and NewtonBotics', async () => {
    const sentPayloads = [];
    global.fetch = jest.fn(async (_url, opts) => {
      sentPayloads.push(JSON.parse(opts.body));
      return { ok: true, status: 201, json: async () => ({ messageId: 'msg-default' }) };
    });

    const emailService = require('../../src/services/emailService');
    await emailService.sendEmail({
      to: 'student@gmail.com',
      subject: 'Welcome',
      text: 'Hello!',
    });

    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0].sender).toEqual({
      email: 'robotics.club@rishihood.edu.in',
      name: 'NewtonBotics',
    });
    expect(sentPayloads[0].replyTo).toEqual({
      email: 'robotics.club@rishihood.edu.in',
      name: 'NewtonBotics',
    });
  });

  test('supports EMAIL_FROM, EMAIL_FROM_NAME, EMAIL_REPLY_TO, and EMAIL_REPLY_TO_NAME overrides', async () => {
    process.env.EMAIL_FROM = 'noreply@newtonbotics.in';
    process.env.EMAIL_FROM_NAME = 'NewtonBotics Lab';
    process.env.EMAIL_REPLY_TO = 'robotics.club@rishihood.edu.in';
    process.env.EMAIL_REPLY_TO_NAME = 'NewtonBotics Support';

    const sentPayloads = [];
    global.fetch = jest.fn(async (_url, opts) => {
      sentPayloads.push(JSON.parse(opts.body));
      return { ok: true, status: 201, json: async () => ({ messageId: 'msg-custom' }) };
    });

    const emailService = require('../../src/services/emailService');
    await emailService.sendEmail({
      to: 'student@gmail.com',
      subject: 'Custom Sender Test',
      text: 'Testing overrides.',
    });

    expect(sentPayloads[0].sender).toEqual({
      email: 'noreply@newtonbotics.in',
      name: 'NewtonBotics Lab',
    });
    expect(sentPayloads[0].replyTo).toEqual({
      email: 'robotics.club@rishihood.edu.in',
      name: 'NewtonBotics Support',
    });
  });

  test('sends sanitized club notification for sensitive OTP email without leaking OTP or creating loops', async () => {
    process.env.OUTGOING_EMAIL_NOTIFY_ENABLED = 'true';
    process.env.ADMIN_NOTIFY_EMAIL = 'robotics.club@rishihood.edu.in';

    const sentPayloads = [];
    global.fetch = jest.fn(async (_url, opts) => {
      sentPayloads.push(JSON.parse(opts.body));
      return { ok: true, status: 201, json: async () => ({ messageId: `msg-${sentPayloads.length}` }) };
    });

    const emailService = require('../../src/services/emailService');
    await emailService.sendPasswordResetOtpEmail({
      email: 'member.user@gmail.com',
      otp: '987654',
    });

    // Exactly 2 emails: the user OTP email + 1 sanitized club copy (no recursive loop!)
    expect(sentPayloads).toHaveLength(2);
    expect(sentPayloads[0].to[0].email).toBe('member.user@gmail.com');
    expect(sentPayloads[0].htmlContent).toContain('987654');

    const clubCopy = sentPayloads[1];
    expect(clubCopy.to[0].email).toBe('robotics.club@rishihood.edu.in');
    expect(clubCopy.replyTo.email).toBe('robotics.club@rishihood.edu.in');
    expect(clubCopy.htmlContent).not.toContain('987654');
    expect(clubCopy.textContent).not.toContain('987654');
    expect(clubCopy.htmlContent).not.toContain('member.user@gmail.com');
    expect(clubCopy.htmlContent).toContain('***@gmail.com');
  });

  test('does not trigger recursive club notification when sending directly to club mailbox', async () => {
    process.env.OUTGOING_EMAIL_NOTIFY_ENABLED = 'true';
    process.env.ADMIN_NOTIFY_EMAIL = 'robotics.club@rishihood.edu.in';

    const sentPayloads = [];
    global.fetch = jest.fn(async (_url, opts) => {
      sentPayloads.push(JSON.parse(opts.body));
      return { ok: true, status: 201, json: async () => ({ messageId: 'msg-admin' }) };
    });

    const emailService = require('../../src/services/emailService');
    await emailService.sendContactNotificationToAdmin({
      subject: 'Question',
      name: 'Alice',
      email: 'alice@gmail.com',
      message: 'Hello!',
    });

    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0].to[0].email).toBe('robotics.club@rishihood.edu.in');
  });
});
