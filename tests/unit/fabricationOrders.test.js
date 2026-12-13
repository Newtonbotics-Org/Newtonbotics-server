const express = require('express');
const request = require('supertest');
const { errorHandler } = require('../../src/middleware/errorHandler');
const {
  calculate3DPrintingPrice,
  calculateDoomSpecialPrice,
  calculateLaserEngravingPrice,
} = require('../../src/services/fabricationPricingService');

jest.mock('../../src/middleware/auth', () => ({
  verifyToken: (req, res, next) => {
    if (!req.headers.authorization) return res.status(401).json({ success: false });
    const subrolesHeader = req.headers['x-test-subroles'];
    req.user = {
      id: '507f1f77bcf86cd799439099',
      _id: '507f1f77bcf86cd799439099',
      firstName: 'Test',
      lastName: 'Manager',
      role: req.headers['x-test-role'] || 'team_member',
      subroles: typeof subrolesHeader === 'string' && subrolesHeader.trim()
        ? subrolesHeader.split(',').map((s) => s.trim())
        : [],
    };
    next();
  },
}));

const mockStore = new Map();

jest.mock('../../src/models/FabricationOrder', () => {
  const ORDER_STATUSES = [
    'Pending Review',
    'Awaiting Payment',
    'Payment Received',
    'Processing',
    'Completed',
    'Rejected',
    'Cancelled',
  ];
  const SERVICE_TYPES = ['3d_printing', 'laser_engraving'];

  function makeQuery(result) {
    const q = {
      select: jest.fn(() => q),
      sort: jest.fn(() => q),
      limit: jest.fn(() => q),
      then(resolve) {
        resolve(result);
      },
    };
    return q;
  }

  return {
    ORDER_STATUSES,
    SERVICE_TYPES,
    create: jest.fn(async (doc) => {
      const id = `507f1f77bcf86cd7994390${String(mockStore.size + 10).padStart(2, '0')}`;
      const record = {
        _id: id,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...doc,
      };
      mockStore.set(id, record);
      return record;
    }),
    find: jest.fn((filter = {}) => {
      const items = Array.from(mockStore.values()).filter((item) => {
        if (filter.isDeleted?.$ne === true && item.isDeleted) return false;
        return true;
      });
      return makeQuery(items);
    }),
    findById: jest.fn((id) => makeQuery(mockStore.get(id) || null)),
    findOne: jest.fn((filter) => {
      const found = Array.from(mockStore.values()).find((item) => {
        if (item.trackingTokenHash !== filter.trackingTokenHash) return false;
        if (filter.isDeleted?.$ne === true && item.isDeleted) return false;
        return true;
      });
      return makeQuery(found || null);
    }),
    findOneAndUpdate: jest.fn(async (filter, update) => {
      const existing = mockStore.get(filter._id);
      if (!existing) return null;
      if (filter.isDeleted?.$ne === true && existing.isDeleted) return null;
      if (filter.status) {
        if (typeof filter.status === 'string' && existing.status !== filter.status) return null;
        if (filter.status.$in && !filter.status.$in.includes(existing.status)) return null;
      }
      if (filter.paymentStatus && existing.paymentStatus !== filter.paymentStatus) return null;
      const next = {
        ...existing,
        ...(update.$set || {}),
        auditHistory: [
          ...(existing.auditHistory || []),
          ...(update.$push?.auditHistory ? [update.$push.auditHistory] : []),
        ],
        updatedAt: new Date(),
      };
      mockStore.set(filter._id, next);
      return next;
    }),
  };
});

jest.mock('../../src/models/AdminSettings', () => ({
  getOrCreateGlobalSettings: jest.fn(async () => ({
    fabrication: {
      paymentQrUrl: 'https://res.cloudinary.com/demo/payment-qr.png',
      paymentInstructions: 'Pay via UPI and include order ref',
    },
    save: jest.fn(async () => {}),
  })),
}));

jest.mock('../../src/services/emailService', () => ({
  sendFabricationOrderReceivedEmail: jest.fn(async () => ({ sent: true })),
  sendFabricationQuotationEmail: jest.fn(async () => ({ sent: true })),
  sendFabricationPaymentConfirmedEmail: jest.fn(async () => ({ sent: true })),
  sendFabricationStatusEmail: jest.fn(async () => ({ sent: true })),
}));

jest.mock('../../src/models/PrintingColour', () => ({
  countDocuments: jest.fn(async () => 0),
  find: jest.fn(() => ({
    sort: jest.fn(() => ({
      lean: jest.fn(async () => []),
    })),
  })),
  findOne: jest.fn(async () => null),
  findById: jest.fn(async () => null),
  create: jest.fn(async (doc) => ({ _id: '507f1f77bcf86cd799439088', ...doc })),
}));

jest.mock('../../src/services/budgetService', () => {
  const actual = jest.requireActual('../../src/services/budgetService');
  return {
    ...actual,
    recordLedgerEntry: jest.fn(async () => ({ transaction: { _id: 'tx_mock' }, deduplicated: false })),
  };
});

const emailService = require('../../src/services/emailService');
const fabricationRouter = require('../../src/routes/fabricationOrders');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/fabrication-orders', fabricationRouter);
  app.use(errorHandler);
  return app;
}

describe('Fabrication Pricing Rules', () => {
  test('calculates minute-based print time charges accurately at ₹0.30/min after 60 min', () => {
    expect(calculate3DPrintingPrice({ weightGrams: 10, printTimeHours: 0, printTimeMinutes: 30, colourCount: 1 }).timeCharge).toBe(0);
    expect(calculate3DPrintingPrice({ weightGrams: 10, printTimeHours: 1, printTimeMinutes: 0, colourCount: 1 }).timeCharge).toBe(0);
    expect(calculate3DPrintingPrice({ weightGrams: 10, printTimeHours: 1, printTimeMinutes: 1, colourCount: 1 }).timeCharge).toBe(0.3);
    expect(calculate3DPrintingPrice({ weightGrams: 10, printTimeHours: 1, printTimeMinutes: 30, colourCount: 1 }).timeCharge).toBe(9);
    expect(calculate3DPrintingPrice({ weightGrams: 10, printTimeHours: 2, printTimeMinutes: 0, colourCount: 1 }).timeCharge).toBe(18);
    expect(calculate3DPrintingPrice({ weightGrams: 80, printTimeHours: 7, printTimeMinutes: 0, colourCount: 1 }).timeCharge).toBe(108);

    // Allows 0 hours and 0 minutes
    expect(calculate3DPrintingPrice({ weightGrams: 10, printTimeHours: 0, printTimeMinutes: 0, colourCount: 1 }).exactTotal).toBe(64);
    expect(calculate3DPrintingPrice({ weightGrams: 10, printTimeHours: 0, printTimeMinutes: 0, colourCount: 1 }).total).toBe(60);
  });

  test('verifies all four sample calculations and rounds final total to nearest ₹10', () => {
    const sample1 = calculate3DPrintingPrice({ weightGrams: 10, printTimeHours: 1, printTimeMinutes: 0, colourCount: 1 });
    expect(sample1.exactTotal).toBe(64);
    expect(sample1.total).toBe(60);

    const sample2 = calculate3DPrintingPrice({ weightGrams: 50, printTimeHours: 3, printTimeMinutes: 0, colourCount: 2 });
    expect(sample2.exactTotal).toBe(186);
    expect(sample2.total).toBe(190);

    const sample3 = calculate3DPrintingPrice({ weightGrams: 80, printTimeHours: 7, printTimeMinutes: 0, colourCount: 1 });
    expect(sample3.exactTotal).toBe(270);
    expect(sample3.total).toBe(270);

    const sample4 = calculate3DPrintingPrice({ weightGrams: 269, printTimeHours: 11, printTimeMinutes: 30, colourCount: 1 });
    expect(sample4.exactTotal).toBe(615.6);
    expect(sample4.total).toBe(620);

    // Rounding boundary examples: 584 -> 580, 585 -> 590, 615.60 -> 620
    const { roundToNearestTen } = require('../../src/services/fabricationPricingService');
    expect(roundToNearestTen(584)).toBe(580);
    expect(roundToNearestTen(585)).toBe(590);
    expect(roundToNearestTen(615.6)).toBe(620);

    // Invalid minutes & hours
    expect(() => calculate3DPrintingPrice({ weightGrams: 10, printTimeHours: 1, printTimeMinutes: -1 })).toThrow();
    expect(() => calculate3DPrintingPrice({ weightGrams: 10, printTimeHours: 1, printTimeMinutes: 60 })).toThrow();
    expect(() => calculate3DPrintingPrice({ weightGrams: 10, printTimeHours: 1, printTimeMinutes: 1.5 })).toThrow();
    expect(() => calculate3DPrintingPrice({ weightGrams: 10, printTimeHours: -1, printTimeMinutes: 0 })).toThrow();
    expect(() => calculate3DPrintingPrice({ weightGrams: 10, printTimeHours: 1.5, printTimeMinutes: 0 })).toThrow();
  });

  test('calculates fixed ₹80 for laser engraving', () => {
    expect(calculateLaserEngravingPrice().total).toBe(80);
  });
});

describe('Fabrication Orders API & Workflow', () => {
  beforeEach(() => {
    mockStore.clear();
    jest.clearAllMocks();
    emailService.sendFabricationOrderReceivedEmail.mockResolvedValue({ sent: true });
    emailService.sendFabricationQuotationEmail.mockResolvedValue({ sent: true });
    emailService.sendFabricationPaymentConfirmedEmail.mockResolvedValue({ sent: true });
    emailService.sendFabricationStatusEmail.mockResolvedValue({ sent: true });
  });

  test('public submission succeeds without login, ignores mass assignment, and masks PII on tracking', async () => {
    const app = createApp();
    const res = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Aarush Gupta',
      customerPhone: '+91 9876543210',
      customerEmail: 'aarush@example.com',
      serviceType: '3d_printing',
      modelName: 'Rover Wheel',
      modelUrl: 'https://makerworld.com/en/models/12345',
      modelHeightCm: 10,
      colourCount: 2,
      selectedColours: ['Black', 'Red'],
      status: 'Completed',
      quotedAmount: 1,
    });

    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('Pending Review');
    expect(res.body.data.trackingToken).toMatch(/^[a-f0-9]{64}$/);
    expect(res.body.data.orderReference).toMatch(/^NB-ORD-/);

    const trackRes = await request(app).get(`/api/fabrication-orders/track/${res.body.data.trackingToken}`);
    expect(trackRes.status).toBe(200);
    expect(trackRes.body.data.order.orderReference).toBe(res.body.data.orderReference);
    expect(trackRes.body.data.order.customerEmail).toBeUndefined();
    expect(trackRes.body.data.order.customerPhone).toBeUndefined();
    expect(trackRes.body.data.order.internalNotes).toBeUndefined();
    expect(trackRes.body.data.order.trackingTokenHash).toBeUndefined();

    const wrongToken = '0'.repeat(64);
    expect((await request(app).get(`/api/fabrication-orders/track/${wrongToken}`)).status).toBe(404);
    expect((await request(app).get('/api/fabrication-orders/track/bad-token')).status).toBe(400);
  });

  test('supports Default (Original Model Size) vs Custom Size and protects rate-card behind admin auth', async () => {
    const app = createApp();

    // Public unauthenticated rate-card is denied
    const pubRateCard = await request(app).get('/api/fabrication-orders/rate-card');
    expect(pubRateCard.status).toBe(401);

    // Admin rate-card succeeds
    const adminRateCard = await request(app)
      .get('/api/fabrication-orders/admin/rate-card')
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'admin');
    expect(adminRateCard.status).toBe(200);
    expect(adminRateCard.body.data.printing.additionalMinuteRate).toBe(0.3);

    // Default sizing does not require modelHeightCm and ignores stray height values
    const defaultRes = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Default Size User',
      customerPhone: '+91 9876543210',
      customerEmail: 'default@example.com',
      serviceType: '3d_printing',
      modelName: 'Original Bracket',
      modelUrl: 'https://makerworld.com/en/models/55555',
      sizingMode: 'default',
      modelHeightCm: 42,
      colourCount: 1,
    });
    expect(defaultRes.status).toBe(201);

    const defaultTrack = await request(app).get(`/api/fabrication-orders/track/${defaultRes.body.data.trackingToken}`);
    expect(defaultTrack.status).toBe(200);
    expect(defaultTrack.body.data.order.sizingMode).toBe('default');
    expect(defaultTrack.body.data.order.modelHeightCm).toBeNull();

    // Custom sizing requires valid modelHeightCm
    const badCustomRes = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Custom Size User',
      customerPhone: '+91 9876543210',
      customerEmail: 'custom@example.com',
      serviceType: '3d_printing',
      modelName: 'Scaled Bracket',
      modelUrl: 'https://makerworld.com/en/models/55556',
      sizingMode: 'custom',
    });
    expect(badCustomRes.status).toBe(400);

    const okCustomRes = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Custom Size User',
      customerPhone: '+91 9876543210',
      customerEmail: 'custom@example.com',
      serviceType: '3d_printing',
      modelName: 'Scaled Bracket',
      modelUrl: 'https://makerworld.com/en/models/55556',
      sizingMode: 'custom',
      modelHeightCm: 15.5,
    });
    expect(okCustomRes.status).toBe(201);

    const customTrack = await request(app).get(`/api/fabrication-orders/track/${okCustomRes.body.data.trackingToken}`);
    expect(customTrack.status).toBe(200);
    expect(customTrack.body.data.order.sizingMode).toBe('custom');
    expect(customTrack.body.data.order.modelHeightCm).toBe(15.5);

    // Reject models whose original height exceeds 250 mm (25 cm) in default mode
    const badDefaultHeight = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Oversized Default',
      customerPhone: '+91 9876543210',
      customerEmail: 'oversize@example.com',
      serviceType: '3d_printing',
      modelName: 'Oversized Part',
      modelUrl: 'https://makerworld.com/en/models/55557',
      sizingMode: 'default',
      originalHeightMm: 251,
    });
    expect(badDefaultHeight.status).toBe(400);

    // Reject custom height exceeding 25 cm (250 mm)
    const badCustomHeight = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Oversized Custom',
      customerPhone: '+91 9876543210',
      customerEmail: 'oversize@example.com',
      serviceType: '3d_printing',
      modelName: 'Oversized Custom Part',
      modelUrl: 'https://makerworld.com/en/models/55558',
      sizingMode: 'custom',
      modelHeightCm: 25.1,
    });
    expect(badCustomHeight.status).toBe(400);

    // Accept valid 250 mm (25 cm) boundary in both default and custom modes
    const boundaryDefault = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Max Boundary Default',
      customerPhone: '+91 9876543210',
      customerEmail: 'boundary@example.com',
      serviceType: '3d_printing',
      modelName: 'Max Part',
      modelUrl: 'https://makerworld.com/en/models/55559',
      sizingMode: 'default',
      originalHeightMm: 250,
    });
    expect(boundaryDefault.status).toBe(201);

    const boundaryCustom = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Max Boundary Custom',
      customerPhone: '+91 9876543210',
      customerEmail: 'boundary2@example.com',
      serviceType: '3d_printing',
      modelName: 'Max Custom Part',
      modelUrl: 'https://makerworld.com/en/models/55560',
      sizingMode: 'custom',
      modelHeightCm: 25,
    });
    expect(boundaryCustom.status).toBe(201);
  });

  test('rejects invalid customer info, unsafe model URLs, and handles email failure without corrupting order', async () => {
    const app = createApp();
    const badUrl = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Test User',
      customerPhone: '+91 9876543210',
      customerEmail: 'test@example.com',
      serviceType: 'laser_engraving',
      modelName: 'Keychain',
      modelUrl: 'javascript:alert(1)',
    });
    expect(badUrl.status).toBe(400);

    emailService.sendFabricationOrderReceivedEmail.mockRejectedValueOnce(new Error('SMTP down'));
    const okEngraving = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Test User',
      customerPhone: '+91 9876543210',
      customerEmail: 'test@example.com',
      serviceType: 'laser_engraving',
      engravingImages: [
        {
          imageUrl: 'https://res.cloudinary.com/demo/image/upload/v1/keychain.png',
          fileName: 'keychain.png',
          quantity: 2,
        },
      ],
    });
    expect(okEngraving.status).toBe(201);
    expect(okEngraving.body.data.emailSent).toBe(false);
    expect(okEngraving.body.data.status).toBe('Pending Review');

    const okTrack = await request(app).get(`/api/fabrication-orders/track/${okEngraving.body.data.trackingToken}`);
    expect(okTrack.status).toBe(200);
    expect(okTrack.body.data.order.totalEngravingQuantity).toBe(2);
    expect(okTrack.body.data.order.engravingImages[0].lineTotal).toBe(160);
  });

  test('enforces allowed and denied roles on admin order endpoints', async () => {
    const app = createApp();
    expect((await request(app).get('/api/fabrication-orders/admin')).status).toBe(401);

    for (const denied of ['event_manager', 'project_manager', 'social_media_manager', 'inventory_management', '']) {
      const res = await request(app)
        .get('/api/fabrication-orders/admin')
        .set('Authorization', 'Bearer tok')
        .set('x-test-role', 'team_member')
        .set('x-test-subroles', denied);
      expect(res.status).toBe(403);
    }

    for (const allowed of [
      { role: 'admin', subroles: '' },
      { role: 'team_member', subroles: 'lab_president' },
      { role: 'team_member', subroles: 'lab_vice_president' },
      { role: 'team_member', subroles: 'finance_manager' },
    ]) {
      const res = await request(app)
        .get('/api/fabrication-orders/admin')
        .set('Authorization', 'Bearer tok')
        .set('x-test-role', allowed.role)
        .set('x-test-subroles', allowed.subroles);
      expect(res.status).toBe(200);
    }
  });

  test('enforces strict workflow: no Processing before payment, +7 day delivery on payment, no duplicate confirmation', async () => {
    const app = createApp();
    const createRes = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Riya Sharma',
      customerPhone: '+91 9876543210',
      customerEmail: 'riya@example.com',
      serviceType: '3d_printing',
      modelName: 'Bracket',
      modelUrl: 'https://makerworld.com/en/models/99',
      modelHeightCm: 8,
      colourCount: 2,
      selectedColours: ['Black', 'Blue'],
    });
    const orderId = Array.from(mockStore.keys())[0];
    expect(createRes.status).toBe(201);

    // Cannot enter Processing before payment
    const earlyProcess = await request(app)
      .post(`/api/fabrication-orders/admin/${orderId}/status`)
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'team_member')
      .set('x-test-subroles', 'finance_manager')
      .send({ status: 'Processing' });
    expect(earlyProcess.status).toBe(409);

    // Reject invalid hours/minutes on quote endpoint
    const badMinQuote = await request(app)
      .post(`/api/fabrication-orders/admin/${orderId}/quote`)
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'team_member')
      .set('x-test-subroles', 'lab_president')
      .send({ estimatedWeightGrams: 50, estimatedPrintTimeHours: 1, estimatedPrintTimeMinutes: 60 });
    expect(badMinQuote.status).toBe(400);

    // Quote (50g, 3h 0m, 2 colours -> exact ₹186, rounded ₹190)
    const quoteRes = await request(app)
      .post(`/api/fabrication-orders/admin/${orderId}/quote`)
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'team_member')
      .set('x-test-subroles', 'lab_president')
      .send({ estimatedWeightGrams: 50, estimatedPrintTimeHours: 3, estimatedPrintTimeMinutes: 0 });
    expect(quoteRes.status).toBe(200);
    expect(quoteRes.body.data.item.quotedAmount).toBe(190);
    expect(quoteRes.body.data.item.pricingBreakdown.totalMinutes).toBe(180);
    expect(quoteRes.body.data.item.pricingBreakdown.billableMinutes).toBe(120);
    expect(quoteRes.body.data.item.status).toBe('Awaiting Payment');
    expect(quoteRes.body.data.item.paymentStatus).toBe('unpaid');

    // Confirm payment -> sets +7 days delivery date
    const payRes = await request(app)
      .post(`/api/fabrication-orders/admin/${orderId}/confirm-payment`)
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'team_member')
      .set('x-test-subroles', 'finance_manager')
      .send({ paymentReference: 'UPI-12345' });
    expect(payRes.status).toBe(200);
    expect(payRes.body.data.item.status).toBe('Payment Received');
    expect(payRes.body.data.item.paymentStatus).toBe('paid');
    const diffDays =
      (new Date(payRes.body.data.item.estimatedDeliveryDate).getTime() -
        new Date(payRes.body.data.item.paymentConfirmedAt).getTime()) /
      (24 * 60 * 60 * 1000);
    expect(diffDays).toBeGreaterThanOrEqual(7);

    // Duplicate payment confirmation rejected
    const dupPay = await request(app)
      .post(`/api/fabrication-orders/admin/${orderId}/confirm-payment`)
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'admin')
      .send({});
    expect(dupPay.status).toBe(409);

    // Processing -> Completed
    const procRes = await request(app)
      .post(`/api/fabrication-orders/admin/${orderId}/status`)
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'admin')
      .send({ status: 'Processing' });
    expect(procRes.status).toBe(200);
    expect(procRes.body.data.item.status).toBe('Processing');

    const compRes = await request(app)
      .post(`/api/fabrication-orders/admin/${orderId}/status`)
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'admin')
      .send({ status: 'Completed' });
    expect(compRes.status).toBe(200);
    expect(compRes.body.data.item.status).toBe('Completed');
  });

  test('supports multi-image laser engraving with server-calculated ₹80/item pricing and rejects invalid payloads', async () => {
    const app = createApp();

    // Reject empty engravingImages
    const emptyRes = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Ananya',
      customerPhone: '+91 9876543210',
      customerEmail: 'ananya@example.com',
      serviceType: 'laser_engraving',
      engravingImages: [],
    });
    expect(emptyRes.status).toBe(400);

    // Reject disallowed executable file extension
    const exeRes = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Ananya',
      customerPhone: '+91 9876543210',
      customerEmail: 'ananya@example.com',
      serviceType: 'laser_engraving',
      engravingImages: [
        { imageUrl: 'https://res.cloudinary.com/demo/image/upload/v1/payload.exe', fileName: 'payload.exe', quantity: 1 },
      ],
    });
    expect(exeRes.status).toBe(400);

    // Reject fractional or zero quantity
    const badQtyRes = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Ananya',
      customerPhone: '+91 9876543210',
      customerEmail: 'ananya@example.com',
      serviceType: 'laser_engraving',
      engravingImages: [
        { imageUrl: 'https://res.cloudinary.com/demo/image/upload/v1/logo.png', fileName: 'logo.png', quantity: 1.5 },
      ],
    });
    expect(badQtyRes.status).toBe(400);

    // Create valid 3-image engraving order (2 + 3 + 1 = 6 items -> ₹480), ignoring client-tampered totals
    const createRes = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Ananya',
      customerPhone: '+91 9876543210',
      customerEmail: 'ananya@example.com',
      serviceType: 'laser_engraving',
      quotedAmount: 1,
      engravingImages: [
        { imageUrl: 'https://res.cloudinary.com/demo/image/upload/v1/badge.png', fileName: 'badge.png', quantity: 2, unitPrice: 1, lineTotal: 2 },
        { imageUrl: 'https://res.cloudinary.com/demo/image/upload/v1/logo.svg', fileName: 'logo.svg', quantity: 3, unitPrice: 5, lineTotal: 15 },
        { imageUrl: 'https://res.cloudinary.com/demo/image/upload/v1/nameplate.jpg', fileName: 'nameplate.jpg', quantity: 1 },
      ],
    });
    expect(createRes.status).toBe(201);
    expect(createRes.body.data.status).toBe('Pending Review');

    // Track endpoint exposes server-calculated engravingImages and totalEngravingQuantity (case-insensitive hex)
    const trackRes = await request(app).get(
      `/api/fabrication-orders/track/${createRes.body.data.trackingToken.toUpperCase()}`
    );
    expect(trackRes.status).toBe(200);
    expect(trackRes.body.data.order.totalEngravingQuantity).toBe(6);
    expect(trackRes.body.data.order.engravingImages).toHaveLength(3);
    expect(trackRes.body.data.order.engravingImages[0].unitPrice).toBe(80);
    expect(trackRes.body.data.order.engravingImages[0].lineTotal).toBe(160);
    expect(trackRes.body.data.order.engravingImages[1].lineTotal).toBe(240);
    expect(trackRes.body.data.order.engravingImages[2].lineTotal).toBe(80);

    // Admin quote uses server-calculated engraving total (₹480)
    const orderId = Array.from(mockStore.keys())[0];
    const quoteRes = await request(app)
      .post(`/api/fabrication-orders/admin/${orderId}/quote`)
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'team_member')
      .set('x-test-subroles', 'lab_president')
      .send({});
    expect(quoteRes.status).toBe(200);
    expect(quoteRes.body.data.item.quotedAmount).toBe(480);
    expect(quoteRes.body.data.item.status).toBe('Awaiting Payment');
  });

  test('supports Doom Special orders with name, phone & email, fixed ₹499×qty pricing (1–5), tracking, and feature flag', async () => {
    const app = createApp();

    // Fixed unit price and quantity calculations (1, 2, 3, 5)
    expect(calculateDoomSpecialPrice(1).total).toBe(499);
    expect(calculateDoomSpecialPrice(2).total).toBe(998);
    expect(calculateDoomSpecialPrice(3).total).toBe(1497);
    expect(calculateDoomSpecialPrice(5).total).toBe(2495);

    // Reject 0, negative, decimal, and >5 (e.g. 6) quantities
    for (const badQty of [0, -1, 1.5, 6]) {
      expect(() => calculateDoomSpecialPrice(badQty)).toThrow();
      const badRes = await request(app).post('/api/fabrication-orders').send({
        customerName: 'Victor Von Doom',
        customerPhone: '+91 9876543210',
        customerEmail: 'doom@example.com',
        serviceType: 'doom_special',
        quantity: badQty,
      });
      expect(badRes.status).toBe(400);
    }

    // Reject missing name, phone, or email
    const noName = await request(app).post('/api/fabrication-orders').send({
      customerPhone: '+91 9876543210',
      customerEmail: 'doom@example.com',
      serviceType: 'doom_special',
    });
    expect(noName.status).toBe(400);

    const noPhone = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Victor Von Doom',
      customerEmail: 'doom@example.com',
      serviceType: 'doom_special',
    });
    expect(noPhone.status).toBe(400);

    const noEmail = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Victor Von Doom',
      customerPhone: '+91 9876543210',
      serviceType: 'doom_special',
    });
    expect(noEmail.status).toBe(400);

    // Submit with name, phone, email, and quantity=5 + attempt price/model manipulation
    const createRes = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Victor Von Doom',
      customerPhone: '+91 9876543210',
      customerEmail: 'doom@example.com',
      serviceType: 'doom_special',
      quantity: 5,
      quotedAmount: 1,
      fixedCharge: 5,
      modelName: 'Tampered Mask',
    });
    expect(createRes.status).toBe(201);
    expect(createRes.body.data.status).toBe('Pending Review');
    expect(createRes.body.data.modelName).toBe('Doctor Doom Doomsday Mask');
    expect(createRes.body.data.emailSent).toBe(true);

    // Tracking works and masks PII (phone & email hidden)
    const trackRes = await request(app).get(`/api/fabrication-orders/track/${createRes.body.data.trackingToken}`);
    expect(trackRes.status).toBe(200);
    expect(trackRes.body.data.order.serviceType).toBe('doom_special');
    expect(trackRes.body.data.order.quantity).toBe(5);
    expect(trackRes.body.data.order.estimatedPrepTime).toBe('3–4 days');
    expect(trackRes.body.data.order.customerPhone).toBeUndefined();
    expect(trackRes.body.data.order.customerEmail).toBeUndefined();

    // Admin quote without weight/time inputs enforces ₹499 * 5 = ₹2495
    const orderId = Array.from(mockStore.keys())[0];
    const quoteRes = await request(app)
      .post(`/api/fabrication-orders/admin/${orderId}/quote`)
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'admin')
      .send({});
    expect(quoteRes.status).toBe(200);
    expect(quoteRes.body.data.item.quotedAmount).toBe(2495);
    expect(quoteRes.body.data.item.customerEmail).toBe('doom@example.com');
    expect(quoteRes.body.data.item.status).toBe('Awaiting Payment');

    // Historical paid/completed order retains its historical quotedAmount (₹700)
    const existingOrder = mockStore.get(orderId);
    mockStore.set(orderId, { ...existingOrder, quotedAmount: 700, paymentStatus: 'paid', status: 'Completed' });
    const histAfterUpdate = await request(app).get(`/api/fabrication-orders/track/${createRes.body.data.trackingToken}`);
    expect(histAfterUpdate.status).toBe(200);
    expect(histAfterUpdate.body.data.order.quotedAmount).toBe(700);

    // Disabling feature flag blocks new public submissions while preserving historical orders
    process.env.DOOM_SPECIAL_ENABLED = 'false';
    try {
      const closedRes = await request(app).post('/api/fabrication-orders').send({
        customerName: 'Late Customer',
        customerPhone: '+91 9876543210',
        customerEmail: 'late@example.com',
        serviceType: 'doom_special',
      });
      expect(closedRes.status).toBe(403);

      const histTrack = await request(app).get(`/api/fabrication-orders/track/${createRes.body.data.trackingToken}`);
      expect(histTrack.status).toBe(200);
    } finally {
      delete process.env.DOOM_SPECIAL_ENABLED;
    }
  });

  test('Doom Special enforces Indian mobile & email validation and normalizes before saving', async () => {
    const app = createApp();
    const initialCount = mockStore.size;

    const badPhones = ['12345', '1234567890', '9999999999', '98765abc10', '+14155552671'];
    for (const badPhone of badPhones) {
      const res = await request(app).post('/api/fabrication-orders').send({
        customerName: 'Victor Von Doom',
        customerPhone: badPhone,
        customerEmail: 'victor@latveria.edu.in',
        serviceType: 'doom_special',
        quantity: 1,
      });
      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    }

    const badEmails = ['not-an-email', 'a..b@example.com', 'user@localhost', 'user@-bad.com'];
    for (const badEmail of badEmails) {
      const res = await request(app).post('/api/fabrication-orders').send({
        customerName: 'Victor Von Doom',
        customerPhone: '+91 98765 43210',
        customerEmail: badEmail,
        serviceType: 'doom_special',
        quantity: 1,
      });
      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    }

    expect(mockStore.size).toBe(initialCount);

    for (const rawPhone of ['9876543210', '919876543210', ' +91 98765-43210 ']) {
      const okRes = await request(app).post('/api/fabrication-orders').send({
        customerName: '  Victor Von Doom  ',
        customerPhone: rawPhone,
        customerEmail: '  Victor+Doom@Gmail.Com  ',
        serviceType: 'doom_special',
        quantity: 2,
      });
      expect(okRes.status).toBe(201);
      const savedOrder = Array.from(mockStore.values()).pop();
      expect(savedOrder.customerPhone).toBe('+919876543210');
      expect(savedOrder.customerEmail).toBe('victor+doom@gmail.com');
      expect(savedOrder.customerName).toBe('Victor Von Doom');
    }

    for (const blockedEmail of [
      'student@rishihood.edu.in',
      'STUDENT@RISHIHOOD.EDU.IN',
      'alice@mail.rishihood.edu.in',
      'bob@cs.dept.Rishihood.Edu.In',
    ]) {
      const blockedDoomRes = await request(app).post('/api/fabrication-orders').send({
        customerName: 'College User',
        customerPhone: '9876543210',
        customerEmail: blockedEmail,
        serviceType: 'doom_special',
        quantity: 1,
      });
      expect(blockedDoomRes.status).toBe(400);
      expect(JSON.stringify(blockedDoomRes.body)).toMatch(/personal email address instead of your Rishihood college email/i);

      const blocked3dRes = await request(app).post('/api/fabrication-orders').send({
        customerName: 'College User',
        customerPhone: '9876543210',
        customerEmail: blockedEmail,
        serviceType: '3d_printing',
        modelName: 'Bracket',
        modelUrl: 'https://example.com/bracket.stl',
        sizingMode: 'default',
      });
      expect(blocked3dRes.status).toBe(400);
      expect(JSON.stringify(blocked3dRes.body)).toMatch(/personal email address instead of your Rishihood college email/i);
    }
  });

  test('Admin order soft deletion enforces authorization, preserves financial/audit records, and blocks access', async () => {
    const app = createApp();

    const createRes = await request(app).post('/api/fabrication-orders').send({
      customerName: 'Doom Test Buyer',
      customerPhone: '+91 98765 43210',
      customerEmail: 'buyer@gmail.com',
      serviceType: 'doom_special',
      quantity: 2,
    });
    expect(createRes.status).toBe(201);
    const trackingToken = createRes.body.data.trackingToken;
    const createdOrder = Array.from(mockStore.values()).find(
      (o) => o.orderReference === createRes.body.data.orderReference
    );
    expect(createdOrder).toBeDefined();

    // Quote the order first to verify financial records remain preserved after soft delete
    const quoteRes = await request(app)
      .post(`/api/fabrication-orders/admin/${createdOrder._id}/quote`)
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'team_member')
      .set('x-test-subroles', 'finance_manager')
      .send({});
    expect(quoteRes.status).toBe(200);
    expect(quoteRes.body.data.item.quotedAmount).toBe(998);

    // Unauthenticated and unauthorized roles cannot delete
    const unauthRes = await request(app).delete(`/api/fabrication-orders/admin/${createdOrder._id}`);
    expect(unauthRes.status).toBe(401);

    const forbiddenRes = await request(app)
      .delete(`/api/fabrication-orders/admin/${createdOrder._id}`)
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'team_member')
      .set('x-test-subroles', 'event_manager');
    expect(forbiddenRes.status).toBe(403);

    // Nonexistent order returns 404
    const missingRes = await request(app)
      .delete('/api/fabrication-orders/admin/507f1f77bcf86cd7994390ff')
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'admin');
    expect(missingRes.status).toBe(404);

    // Authorized deletion soft-deletes and preserves quotedAmount & auditHistory
    const deleteRes = await request(app)
      .delete(`/api/fabrication-orders/admin/${createdOrder._id}`)
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'team_member')
      .set('x-test-subroles', 'finance_manager')
      .send({ reason: 'Duplicate test order' });
    expect(deleteRes.status).toBe(200);
    expect(deleteRes.body.success).toBe(true);

    const stored = mockStore.get(createdOrder._id);
    expect(stored.isDeleted).toBe(true);
    expect(stored.quotedAmount).toBe(998);
    expect(stored.deleteReason).toBe('Duplicate test order');
    expect(stored.auditHistory.some((entry) => entry.action === 'order_deleted')).toBe(true);

    // Deleted order is hidden from admin list, admin detail, public tracking, and second delete
    const listRes = await request(app)
      .get('/api/fabrication-orders/admin')
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'admin');
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.items.some((item) => item._id === createdOrder._id)).toBe(false);

    const detailRes = await request(app)
      .get(`/api/fabrication-orders/admin/${createdOrder._id}`)
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'admin');
    expect(detailRes.status).toBe(404);

    const trackRes = await request(app).get(`/api/fabrication-orders/track/${trackingToken}`);
    expect(trackRes.status).toBe(404);

    const secondDelete = await request(app)
      .delete(`/api/fabrication-orders/admin/${createdOrder._id}`)
      .set('Authorization', 'Bearer tok')
      .set('x-test-role', 'admin');
    expect(secondDelete.status).toBe(404);
  });
});
