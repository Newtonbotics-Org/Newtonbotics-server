const crypto = require('crypto');
const mongoose = require('mongoose');
const { sanitizeValue } = require('../../src/middleware/inputSanitizer');
const RefreshSession = require('../../src/models/RefreshSession');
const {
  hashRefreshToken,
  createRefreshSession,
  rotateRefreshSession,
  revokeSessionByToken,
  revokeAllUserSessions,
} = require('../../src/services/refreshSessionService');
const { validateUploadedBuffer } = require('../../src/utils/fileValidation');

describe('Phase 2 Security: Input Sanitization, Refresh Rotation & Upload Validation', () => {
  describe('inputSanitizer', () => {
    test('strips MongoDB $ operators and prototype-pollution keys while preserving $ in strings', () => {
      const payload = JSON.parse(
        '{"email":{"$ne":""},"priceLabel":"$499","nested":{"$gt":0,"ok":1},"__proto__":{"isAdmin":true},"constructor":{"bad":1}}'
      );
      const clean = sanitizeValue(payload);
      expect(clean.email).toEqual({});
      expect(clean.priceLabel).toBe('$499');
      expect(clean.nested).toEqual({ ok: 1 });
      expect(Object.prototype.hasOwnProperty.call(clean, '__proto__')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(clean, 'constructor')).toBe(false);
    });
  });

  describe('RefreshSession Rotation & Replay Detection', () => {
    const origFlag = process.env.TEST_REFRESH_SESSIONS;

    beforeEach(() => {
      process.env.TEST_REFRESH_SESSIONS = 'true';
      jest.restoreAllMocks();
    });

    afterEach(() => {
      process.env.TEST_REFRESH_SESSIONS = origFlag;
    });

    test('rotates token once, detects replay after grace window and revokes family, allows 409 within grace', async () => {
      const store = new Map();
      jest.spyOn(RefreshSession, 'create').mockImplementation(async (doc) => {
        const record = { ...doc, consumedAt: null, revokedAt: null, revokedReason: null };
        store.set(doc.tokenHash, record);
        return record;
      });
      jest.spyOn(RefreshSession, 'findOneAndUpdate').mockImplementation(async (query, update) => {
        const rec = store.get(query.tokenHash);
        if (!rec || rec.revokedAt || rec.consumedAt || rec.expiresAt <= new Date()) return null;
        Object.assign(rec, update.$set);
        return { ...rec };
      });
      jest.spyOn(RefreshSession, 'findOne').mockImplementation(({ tokenHash }) => ({
        lean: async () => store.get(tokenHash) || null,
      }));
      jest.spyOn(RefreshSession, 'updateMany').mockImplementation(async (filter, update) => {
        let modifiedCount = 0;
        for (const rec of store.values()) {
          if (
            (!filter.familyId || rec.familyId === filter.familyId) &&
            (!filter.userId || String(rec.userId) === String(filter.userId)) &&
            rec.revokedAt === null
          ) {
            Object.assign(rec, update.$set);
            modifiedCount += 1;
          }
        }
        return { modifiedCount };
      });

      const userId = new mongoose.Types.ObjectId();
      let counter = 0;
      const mockUser = {
        _id: userId,
        generateAuthToken: () => `access-${++counter}`,
        generateRefreshToken: () => `refresh-${++counter}-${crypto.randomUUID()}`,
      };

      const initialRefresh = 'initial-refresh-token-1';
      await createRefreshSession({ userId, refreshToken: initialRefresh, familyId: 'fam-1' });
      const storedInitial = store.get(hashRefreshToken(initialRefresh));
      expect(storedInitial).toBeDefined();
      expect(storedInitial.tokenHash).not.toBe(initialRefresh);

      // First valid rotation succeeds
      const first = await rotateRefreshSession({ refreshToken: initialRefresh, user: mockUser });
      expect(first.ok).toBe(true);
      expect(first.familyId).toBe('fam-1');
      expect(first.refreshToken).not.toBe(initialRefresh);

      // Concurrent reuse within 10s grace returns 409 without revoking family
      const concurrent = await rotateRefreshSession({ refreshToken: initialRefresh, user: mockUser });
      expect(concurrent.ok).toBe(false);
      expect(concurrent.status).toBe(409);
      expect(concurrent.code).toBe('REFRESH_CONCURRENT_CONFLICT');
      expect(store.get(hashRefreshToken(first.refreshToken)).revokedAt).toBeNull();

      // Replay after 10s grace revokes entire family
      storedInitial.consumedAt = new Date(Date.now() - 15000);
      const replay = await rotateRefreshSession({ refreshToken: initialRefresh, user: mockUser });
      expect(replay.ok).toBe(false);
      expect(replay.status).toBe(401);
      expect(replay.code).toBe('REFRESH_TOKEN_REUSED');
      expect(store.get(hashRefreshToken(first.refreshToken)).revokedAt).not.toBeNull();

      // Logout & user-wide revocation
      const freshToken = 'fresh-tok-2';
      await createRefreshSession({ userId, refreshToken: freshToken, familyId: 'fam-2' });
      expect(await revokeSessionByToken(freshToken, 'user_logout')).toBe(1);
      await createRefreshSession({ userId, refreshToken: 'fresh-tok-3', familyId: 'fam-3' });
      expect(await revokeAllUserSessions(userId, 'password_changed')).toBe(1);

      // Session-managed token (with jti/sessionManaged) cannot fall back to legacy migration if deleted
      const missingManaged = await rotateRefreshSession({
        refreshToken: 'deleted-managed-token',
        decoded: { sub: String(userId), type: 'refresh', sessionManaged: true, jti: 'jti-1' },
        user: mockUser,
      });
      expect(missingManaged.ok).toBe(false);
      expect(missingManaged.status).toBe(401);
      expect(missingManaged.code).toBe('REFRESH_SESSION_NOT_FOUND');

      // Legacy token migration prevents concurrent duplicate migration via 11000 unique key
      jest.spyOn(RefreshSession, 'create').mockRejectedValueOnce({ code: 11000 });
      const legacyRace = await rotateRefreshSession({
        refreshToken: 'legacy-jwt-no-jti',
        decoded: { sub: String(userId), type: 'refresh' },
        user: mockUser,
      });
      expect(legacyRace.ok).toBe(false);
      expect(legacyRace.status).toBe(409);

      // Crash recovery: if successor creation throws after consuming old token, old token stays consumed
      await createRefreshSession({ userId, refreshToken: 'crash-tok-1', familyId: 'fam-crash' });
      jest.spyOn(RefreshSession, 'create').mockRejectedValueOnce(new Error('Simulated crash before issuing successor'));
      await expect(
        rotateRefreshSession({ refreshToken: 'crash-tok-1', user: mockUser })
      ).rejects.toThrow('Simulated crash');
      const retryAfterCrash = await rotateRefreshSession({ refreshToken: 'crash-tok-1', user: mockUser });
      expect(retryAfterCrash.ok).toBe(false);
      expect(retryAfterCrash.status).toBe(409);
    });
  });

  describe('fileValidation', () => {
    test('accepts valid JPEG, PNG, PDF, ASCII STL, and OBJ', () => {
      expect(
        validateUploadedBuffer({
          buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]),
          originalName: 'photo.jpg',
          mimeType: 'image/jpeg',
          profile: 'profile_image',
        }).valid
      ).toBe(true);

      expect(
        validateUploadedBuffer({
          buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
          originalName: 'avatar.png',
          mimeType: 'image/png',
          profile: 'profile_image',
        }).valid
      ).toBe(true);

      expect(
        validateUploadedBuffer({
          buffer: Buffer.from('%PDF-1.7\n1 0 obj', 'ascii'),
          originalName: 'proposal.pdf',
          mimeType: 'application/pdf',
          profile: 'project_document',
        }).valid
      ).toBe(true);

      expect(
        validateUploadedBuffer({
          buffer: Buffer.from('solid cube\n  facet normal 0 0 1\nendsolid cube\n', 'utf8'),
          originalName: 'bracket.stl',
          mimeType: 'model/stl',
          profile: 'fabrication_model',
        }).valid
      ).toBe(true);

      expect(
        validateUploadedBuffer({
          buffer: Buffer.from('# obj\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n', 'utf8'),
          originalName: 'part.obj',
          mimeType: 'model/obj',
          profile: 'fabrication_model',
        }).valid
      ).toBe(true);

      // Valid DOCX ZIP structure vs arbitrary ZIP masquerading as DOCX
      const validDocx = Buffer.concat([
        Buffer.from([0x50, 0x4b, 0x03, 0x04]),
        Buffer.from('[Content_Types].xml word/document.xml', 'latin1'),
      ]);
      expect(
        validateUploadedBuffer({
          buffer: validDocx,
          originalName: 'spec.docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          profile: 'project_document',
        }).valid
      ).toBe(true);

      const fakeZipAsDocx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x66, 0x6f, 0x6f]);
      const fakeCheck = validateUploadedBuffer({
        buffer: fakeZipAsDocx,
        originalName: 'fake.docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        profile: 'project_document',
      });
      expect(fakeCheck.valid).toBe(false);
      expect(fakeCheck.status).toBe(415);
    });

    test('rejects renamed executables, SVG scripts, path traversal, MIME mismatches (415), and oversized files (413)', () => {
      const exeAsJpg = validateUploadedBuffer({
        buffer: Buffer.from('MZ\x90\x00\x03', 'binary'),
        originalName: 'evil.jpg',
        mimeType: 'image/jpeg',
        profile: 'profile_image',
      });
      expect(exeAsJpg.valid).toBe(false);
      expect(exeAsJpg.status).toBe(415);

      const svgAsPng = validateUploadedBuffer({
        buffer: Buffer.from('<svg onload="alert(1)"></svg>', 'utf8'),
        originalName: 'xss.png',
        mimeType: 'image/png',
        profile: 'general_image',
      });
      expect(svgAsPng.valid).toBe(false);
      expect(svgAsPng.status).toBe(415);

      const traversal = validateUploadedBuffer({
        buffer: Buffer.from('%PDF-1.7', 'ascii'),
        originalName: '../../etc/passwd.pdf',
        mimeType: 'application/pdf',
        profile: 'project_document',
      });
      expect(traversal.valid).toBe(false);
      expect(traversal.status).toBe(400);

      const oversized = validateUploadedBuffer({
        buffer: Buffer.alloc(6 * 1024 * 1024, 0xff),
        originalName: 'big.jpg',
        mimeType: 'image/jpeg',
        profile: 'profile_image',
      });
      expect(oversized.valid).toBe(false);
      expect(oversized.status).toBe(413);
    });
  });

  describe('MAX_INFLIGHT_REQUESTS overload protection', () => {
    test('returns 503 Retry-After when concurrent limit is reached while keeping /health/live exempt', async () => {
      const prevLimit = process.env.MAX_INFLIGHT_REQUESTS;
      const prevFlag = process.env.TEST_INFLIGHT_LIMIT;
      try {
        process.env.MAX_INFLIGHT_REQUESTS = '0';
        process.env.TEST_INFLIGHT_LIMIT = 'true';
        const request = require('supertest');
        const app = require('../../src/server');

        const apiRes = await request(app).get('/api/public/stats');
        expect(apiRes.status).toBe(503);
        expect(apiRes.headers['retry-after']).toBe('5');
        expect(apiRes.body.code).toBe('SERVER_BUSY');

        const healthRes = await request(app).get('/health/live');
        expect(healthRes.status).toBe(200);
      } finally {
        process.env.MAX_INFLIGHT_REQUESTS = prevLimit;
        process.env.TEST_INFLIGHT_LIMIT = prevFlag;
      }
    });
  });
});
