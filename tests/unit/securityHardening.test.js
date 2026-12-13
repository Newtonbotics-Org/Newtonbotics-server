const express = require('express');
const request = require('supertest');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-security-jwt-secret';

const mockUserDoc = {
  _id: '507f1f77bcf86cd799439011',
  email: 'member@example.com',
  role: 'team_member',
  firstName: 'Test',
  lastName: 'Member',
  isActive: true,
  permissions: [],
  subroles: [],
};

jest.mock('../../src/models/User', () => ({
  findById: jest.fn(() => ({
    select: jest.fn(async () => mockUserDoc),
  })),
}));

jest.mock('../../src/models/Subrole', () => ({
  find: jest.fn(() => ({
    select: jest.fn(async () => []),
  })),
}));

const mockEquipment = {
  _id: '507f1f77bcf86cd799439031',
  name: 'Oscilloscope',
  checkouts: [
    {
      _id: '507f1f77bcf86cd799439041',
      userId: '507f1f77bcf86cd799439011',
      userNameSnapshot: 'Test Member',
      status: 'checked_out',
      checkoutDate: new Date(),
      toObject() {
        return { ...this };
      },
    },
    {
      _id: '507f1f77bcf86cd799439042',
      userId: '507f1f77bcf86cd799439099',
      userNameSnapshot: 'Other Member',
      status: 'checked_out',
      checkoutNotes: 'Private note',
      checkoutDate: new Date(),
      toObject() {
        return { ...this };
      },
    },
  ],
};

jest.mock('../../src/models/Equipment', () => ({
  findById: jest.fn(() => ({
    select: jest.fn(async () => mockEquipment),
  })),
}));

const { verifyToken, authRateLimit } = require('../../src/middleware/auth');
const { escapeRegex, asSafeString, isSafeHttpUrl } = require('../../src/utils/querySafety');
const { getConnectionStatus } = require('../../src/config/database');
const inventoryRouter = require('../../src/routes/inventory');

describe('Security Hardening Regression Suite', () => {
  test('JWT cross-context token type confusion: rejects non-access tokens', async () => {
    const app = express();
    app.get('/protected', verifyToken, (req, res) => res.json({ ok: true, user: req.user.id }));
    app.use((err, _req, res, _next) => res.status(err.statusCode || 401).json({ success: false, message: err.message }));

    for (const tokenType of ['refresh', 'password_reset', 'password_reset_otp', 'email_verification', 'env_vault_unlock']) {
      const badToken = jwt.sign({ sub: mockUserDoc._id, type: tokenType }, process.env.JWT_SECRET, { expiresIn: '1h' });
      const res = await request(app).get('/protected').set('Authorization', `Bearer ${badToken}`);
      expect(res.status).toBe(401);
    }

    const accessToken = jwt.sign({ sub: mockUserDoc._id, type: 'access' }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const okRes = await request(app).get('/protected').set('Authorization', `Bearer ${accessToken}`);
    expect(okRes.status).toBe(200);
  });

  test('authRateLimit throttles excessive auth requests with 429 when enabled', async () => {
    const prev = process.env.TEST_AUTH_RATE_LIMIT;
    process.env.TEST_AUTH_RATE_LIMIT = 'true';
    try {
      const app = express();
      app.post('/auth/login', authRateLimit, (_req, res) => res.json({ ok: true }));
      for (let i = 0; i < 5; i += 1) {
        const res = await request(app).post('/auth/login');
        expect(res.status).toBe(200);
      }
      const blocked = await request(app).post('/auth/login');
      expect(blocked.status).toBe(429);
    } finally {
      if (prev === undefined) delete process.env.TEST_AUTH_RATE_LIMIT;
      else process.env.TEST_AUTH_RATE_LIMIT = prev;
    }
  });

  test('IDOR protection on equipment checkouts scopes non-managers to own checkouts only', async () => {
    const app = express();
    app.use('/api/inventory', inventoryRouter);
    app.use((err, _req, res, _next) => res.status(err.statusCode || 500).json({ success: false, message: err.message }));

    const memberToken = jwt.sign({ sub: mockUserDoc._id, type: 'access' }, process.env.JWT_SECRET, { expiresIn: '1h' });

    const listRes = await request(app)
      .get(`/api/inventory/equipment/${mockEquipment._id}/checkouts`)
      .set('Authorization', `Bearer ${memberToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.items).toHaveLength(1);
    expect(String(listRes.body.data.items[0].userId)).toBe(mockUserDoc._id);

    const activeRes = await request(app)
      .get(`/api/inventory/equipment/${mockEquipment._id}/checkouts/active`)
      .set('Authorization', `Bearer ${memberToken}`);
    expect(activeRes.status).toBe(200);
    expect(activeRes.body.data.activeCheckouts).toHaveLength(1);
    expect(String(activeRes.body.data.activeCheckouts[0].userId)).toBe(mockUserDoc._id);
  });

  test('querySafety helpers neutralize NoSQL operator objects, regex injection, and unsafe URLs', () => {
    expect(asSafeString({ $ne: '' })).toBe('');
    expect(asSafeString(['a'])).toBe('');
    expect(asSafeString('  Robotics  ')).toBe('Robotics');
    expect(escapeRegex('a+b.*(c)?')).toBe('a\\+b\\.\\*\\(c\\)\\?');
    expect(isSafeHttpUrl('https://res.cloudinary.com/demo/raw/upload/doc.pdf')).toBe(true);
    expect(isSafeHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeHttpUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
  });

  test('getConnectionStatus hides internal host, port, db name, and lastError in production', () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const status = getConnectionStatus();
      expect(status.host).toBeUndefined();
      expect(status.port).toBeUndefined();
      expect(status.name).toBeUndefined();
      expect(status.lastError).toBeUndefined();
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });
});
