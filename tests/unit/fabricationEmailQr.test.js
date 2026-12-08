const {
  sendFabricationQuotationEmail,
  resolvePaymentQrForEmail,
  normalizeExternalQrImageUrl,
} = require('../../src/services/emailService');

describe('Fabrication Quotation Email QR Code Embedding', () => {
  const originalBrevoKey = process.env.BREVO_API_KEY;
  const originalFetch = global.fetch;

  afterEach(() => {
    if (originalBrevoKey === undefined) {
      delete process.env.BREVO_API_KEY;
    } else {
      process.env.BREVO_API_KEY = originalBrevoKey;
    }
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test('normalizeExternalQrImageUrl converts Google Drive share links to direct view image URLs', () => {
    expect(
      normalizeExternalQrImageUrl('https://drive.google.com/file/d/1AbCdEfGhIjK/view?usp=sharing')
    ).toBe('https://drive.google.com/uc?export=view&id=1AbCdEfGhIjK');
    expect(normalizeExternalQrImageUrl('https://cdn.example.com/qr.png')).toBe('https://cdn.example.com/qr.png');
    expect(normalizeExternalQrImageUrl('/local/qr.png')).toBe('');
  });

  test('resolvePaymentQrForEmail falls back to bundled PhonePe QR CID attachment when no external URL is set', () => {
    const qr = resolvePaymentQrForEmail('');
    expect(qr.isInlineCid).toBe(true);
    expect(qr.imgSrc).toBe('cid:phonepe-payment-qr.jpg');
    expect(qr.attachments).toHaveLength(1);
    expect(qr.attachments[0].name).toBe('phonepe-payment-qr.jpg');
    expect(qr.attachments[0].content.length).toBeGreaterThan(100);
  });

  test('sendFabricationQuotationEmail sends Brevo CID attachment and clickable QR HTML when paymentQrUrl is absent', async () => {
    process.env.BREVO_API_KEY = 'test-brevo-key';
    let capturedBody = null;
    global.fetch = jest.fn(async (_url, options) => {
      capturedBody = JSON.parse(options.body);
      return {
        ok: true,
        status: 201,
        json: async () => ({ messageId: '<msg-qr-test>' }),
      };
    });

    const result = await sendFabricationQuotationEmail({
      order: {
        orderReference: 'FAB-2026-0099',
        serviceType: 'doom_special',
        modelName: 'Doctor Doom Doomsday Mask',
        customerName: 'Victor',
        customerEmail: 'victor@rishihood.edu.in',
        quotedAmount: 1698,
        quantity: 2,
        estimatedPrepTime: '3–4 days',
      },
      trackingToken: 'a'.repeat(64),
      paymentQrUrl: '',
      paymentInstructions: 'Scan & pay via PhonePe.',
    });

    expect(result.sent).toBe(true);
    expect(capturedBody.htmlContent).toContain('cid:phonepe-payment-qr.jpg');
    expect(capturedBody.htmlContent).toContain('Scan &amp; Pay via PhonePe / UPI');
    expect(capturedBody.htmlContent).toContain('FAB-2026-0099');
    expect(capturedBody.attachment).toHaveLength(1);
    expect(capturedBody.attachment[0].name).toBe('phonepe-payment-qr.jpg');
  });

  test('sendFabricationQuotationEmail renders clickable image when external paymentQrUrl is configured', async () => {
    process.env.BREVO_API_KEY = 'test-brevo-key';
    let capturedBody = null;
    global.fetch = jest.fn(async (_url, options) => {
      capturedBody = JSON.parse(options.body);
      return {
        ok: true,
        status: 201,
        json: async () => ({ messageId: '<msg-qr-ext>' }),
      };
    });

    const result = await sendFabricationQuotationEmail({
      order: {
        orderReference: 'FAB-2026-0100',
        serviceType: 'doom_special',
        modelName: 'Doctor Doom Doomsday Mask',
        customerName: 'Victor',
        customerEmail: 'victor@rishihood.edu.in',
        quotedAmount: 849,
        quantity: 1,
        estimatedPrepTime: '3–4 days',
      },
      trackingToken: 'b'.repeat(64),
      paymentQrUrl: 'https://cdn.example.com/phonepe-qr.jpg',
      paymentInstructions: 'Scan & pay.',
    });

    expect(result.sent).toBe(true);
    expect(capturedBody.htmlContent).toContain('href="https://cdn.example.com/phonepe-qr.jpg"');
    expect(capturedBody.htmlContent).toContain('src="https://cdn.example.com/phonepe-qr.jpg"');
    expect(capturedBody.attachment).toBeUndefined();
  });
});
