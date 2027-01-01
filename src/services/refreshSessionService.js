const crypto = require('crypto');
const mongoose = require('mongoose');
const RefreshSession = require('../models/RefreshSession');
const { getClientIp } = require('../utils/turnstile');
const logger = require('../utils/logger');

const CONCURRENT_REFRESH_GRACE_MS = 10 * 1000;
const DEFAULT_REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function hashRefreshToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function getRefreshExpiryDate() {
  const raw = process.env.JWT_REFRESH_EXPIRES_IN || '7d';
  const match = /^(\d+)([smhd])$/i.exec(String(raw).trim());
  if (!match) return new Date(Date.now() + DEFAULT_REFRESH_TTL_MS);
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const mult = unit === 's' ? 1000 : unit === 'm' ? 60000 : unit === 'h' ? 3600000 : 86400000;
  return new Date(Date.now() + amount * mult);
}

function isSessionStoreReady() {
  return mongoose.connection.readyState === 1 || process.env.TEST_REFRESH_SESSIONS === 'true';
}

async function createRefreshSession({ userId, refreshToken, familyId = crypto.randomUUID(), req = null }) {
  if (!isSessionStoreReady()) return null;
  try {
    return await RefreshSession.create({
      userId,
      familyId,
      tokenHash: hashRefreshToken(refreshToken),
      userAgent: String(req?.get?.('User-Agent') || '').slice(0, 256),
      ipAddress: req ? String(getClientIp(req) || '').slice(0, 64) : '',
      expiresAt: getRefreshExpiryDate(),
    });
  } catch (err) {
    logger.warn('Failed to persist refresh session', { error: err.message });
    return null;
  }
}

async function rotateRefreshSession({ refreshToken, decoded = null, user, req = null }) {
  const tokenHash = hashRefreshToken(refreshToken);

  if (!isSessionStoreReady()) {
    return {
      ok: true,
      accessToken: user.generateAuthToken(),
      refreshToken: user.generateRefreshToken(),
      legacyFallback: true,
    };
  }

  const now = new Date();
  const consumed = await RefreshSession.findOneAndUpdate(
    {
      tokenHash,
      revokedAt: null,
      consumedAt: null,
      expiresAt: { $gt: now },
    },
    { $set: { consumedAt: now } },
    { new: true }
  );

  let familyId = consumed?.familyId;

  if (!consumed) {
    const existing = await RefreshSession.findOne({ tokenHash }).lean();
    if (existing) {
      if (existing.revokedAt) {
        return { ok: false, status: 401, code: 'REFRESH_TOKEN_REVOKED', message: 'Refresh session has been revoked' };
      }
      if (existing.consumedAt) {
        const elapsedMs = Date.now() - new Date(existing.consumedAt).getTime();
        if (elapsedMs <= CONCURRENT_REFRESH_GRACE_MS) {
          return {
            ok: false,
            status: 409,
            code: 'REFRESH_CONCURRENT_CONFLICT',
            message: 'Concurrent refresh in progress; retry with the latest token',
          };
        }
        await RefreshSession.updateMany(
          { familyId: existing.familyId, revokedAt: null },
          { $set: { revokedAt: now, revokedReason: 'token_replay_detected' } }
        );
        logger.warn('Refresh token replay detected; revoked session family', {
          userId: String(existing.userId),
          familyId: existing.familyId,
        });
        return {
          ok: false,
          status: 401,
          code: 'REFRESH_TOKEN_REUSED',
          message: 'Refresh token reuse detected; session family revoked',
        };
      }
      return { ok: false, status: 401, code: 'REFRESH_TOKEN_EXPIRED', message: 'Refresh session expired' };
    }

    // Newly issued session-managed tokens (with jti/sessionManaged) must NEVER fall back to legacy acceptance
    if (decoded?.jti || decoded?.sessionManaged || process.env.REQUIRE_PERSISTENT_REFRESH_SESSION === 'true') {
      return { ok: false, status: 401, code: 'REFRESH_SESSION_NOT_FOUND', message: 'Refresh session not found' };
    }

    const cutoffRaw = process.env.LEGACY_REFRESH_CUTOFF_ISO;
    if (cutoffRaw) {
      const cutoffMs = Date.parse(cutoffRaw);
      if (Number.isFinite(cutoffMs) && Date.now() > cutoffMs) {
        return { ok: false, status: 401, code: 'LEGACY_SESSION_EXPIRED', message: 'Legacy session migration window has ended' };
      }
    }

    familyId = crypto.randomUUID();
    try {
      // Atomically mark this legacy token consumed so concurrent requests cannot migrate it twice
      await RefreshSession.create({
        userId: user._id,
        familyId,
        tokenHash,
        consumedAt: now,
        userAgent: String(req?.get?.('User-Agent') || '').slice(0, 256),
        ipAddress: req ? String(getClientIp(req) || '').slice(0, 64) : '',
        expiresAt: getRefreshExpiryDate(),
      });
    } catch (err) {
      if (err?.code === 11000) {
        return {
          ok: false,
          status: 409,
          code: 'REFRESH_CONCURRENT_CONFLICT',
          message: 'Concurrent legacy refresh in progress; retry with the latest token',
        };
      }
      throw err;
    }
  }

  const newAccessToken = user.generateAuthToken();
  const newRefreshToken = user.generateRefreshToken();

  await RefreshSession.create({
    userId: user._id,
    familyId,
    tokenHash: hashRefreshToken(newRefreshToken),
    userAgent: String(req?.get?.('User-Agent') || '').slice(0, 256),
    ipAddress: req ? String(getClientIp(req) || '').slice(0, 64) : '',
    expiresAt: getRefreshExpiryDate(),
  });

  return {
    ok: true,
    accessToken: newAccessToken,
    refreshToken: newRefreshToken,
    familyId,
  };
}

async function revokeSessionByToken(refreshToken, reason = 'user_logout') {
  if (!isSessionStoreReady() || !refreshToken) return 0;
  const tokenHash = hashRefreshToken(refreshToken);
  const existing = await RefreshSession.findOne({ tokenHash }).lean();
  if (!existing) return 0;
  const res = await RefreshSession.updateMany(
    { familyId: existing.familyId, revokedAt: null },
    { $set: { revokedAt: new Date(), revokedReason: reason } }
  );
  return res.modifiedCount || 0;
}

async function revokeAllUserSessions(userId, reason = 'security_event') {
  if (!isSessionStoreReady() || !userId) return 0;
  const res = await RefreshSession.updateMany(
    { userId, revokedAt: null },
    { $set: { revokedAt: new Date(), revokedReason: reason } }
  );
  return res.modifiedCount || 0;
}

module.exports = {
  hashRefreshToken,
  createRefreshSession,
  rotateRefreshSession,
  revokeSessionByToken,
  revokeAllUserSessions,
};
