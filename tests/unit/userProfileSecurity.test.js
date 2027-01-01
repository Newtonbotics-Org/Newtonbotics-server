const express = require('express');
const request = require('supertest');
const { getAcademicStartYear } = require('../../src/services/academicYearService');
const { errorHandler } = require('../../src/middleware/errorHandler');

jest.mock('../../src/middleware/auth', () => ({
  verifyToken: (req, res, next) => {
    if (!req.headers.authorization) {
      return res.status(401).json({ success: false, message: 'Access token required' });
    }
    req.user = {
      id: '507f1f77bcf86cd799439011',
      role: req.headers['x-test-role'] || 'student',
      subroles: [],
      permissions: ['read:projects'],
    };
    next();
  },
  requireRole: () => (_req, _res, next) => next(),
  requirePermission: () => (_req, _res, next) => next(),
  requireAdmin: (req, res, next) =>
    req.user.role === 'admin' ? next() : res.status(403).json({ success: false }),
}));

jest.mock('../../src/models/User', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
}));
jest.mock('../../src/models/PastLeader', () => ({}));
jest.mock('../../src/models/Subrole', () => ({
  findOne: jest.fn(),
}));
jest.mock('../../src/models/Project', () => ({}));
jest.mock('../../src/models/Event', () => ({}));
jest.mock('../../src/models/Workshop', () => ({}));
jest.mock('../../src/models/InternalMessage', () => ({}));
jest.mock('../../src/models/NewsApplication', () => ({}));
jest.mock('../../src/models/ProjectRequest', () => ({}));
jest.mock('../../src/services/emailService', () => ({
  sendRoleAssignedEmail: jest.fn(),
}));
jest.mock('../../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const User = require('../../src/models/User');
const Subrole = require('../../src/models/Subrole');
const usersRouter = require('../../src/routes/users');

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/users', usersRouter);
  app.use(errorHandler);
  return app;
}

function makeUserDoc(overrides = {}) {
  const doc = {
    _id: '507f1f77bcf86cd799439011',
    email: 'student@example.com',
    passwordHash: '$2a$12$existinghash',
    firstName: 'Ada',
    lastName: 'Lovelace',
    role: 'student',
    subroles: [],
    permissions: ['read:projects'],
    isActive: true,
    emailVerified: true,
    department: 'Robotics',
    skills: ['ROS'],
    save: jest.fn(async () => doc),
    ...overrides,
  };
  return doc;
}

describe('PUT /api/users/profile security & mass assignment protection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('rejects unauthenticated profile update requests', async () => {
    const res = await request(createApp())
      .put('/api/users/profile')
      .send({ firstName: 'Hack' });

    expect(res.status).toBe(401);
  });

  test('strips subroles, role, permissions, and privileged fields from profile updates', async () => {
    const userDoc = makeUserDoc();
    User.findById.mockResolvedValue(userDoc);
    User.findOne.mockResolvedValue(null);

    const res = await request(createApp())
      .put('/api/users/profile')
      .set('Authorization', 'Bearer student-token')
      .send({
        firstName: 'Grace',
        bio: 'Updated bio',
        subroles: ['president', 'event_manager'],
        role: 'admin',
        permissions: ['system:admin', 'manage:system'],
        isActive: false,
        emailVerified: false,
        email: 'attacker@example.com',
        passwordHash: 'tampered',
        isAdmin: true,
      });

    expect(res.status).toBe(200);
    expect(userDoc.save).toHaveBeenCalledTimes(1);

    // Legitimate fields updated
    expect(userDoc.firstName).toBe('Grace');
    expect(userDoc.bio).toBe('Updated bio');

    // Privileged fields remain untouched
    expect(userDoc.subroles).toEqual([]);
    expect(userDoc.role).toBe('student');
    expect(userDoc.permissions).toEqual(['read:projects']);
    expect(userDoc.isActive).toBe(true);
    expect(userDoc.emailVerified).toBe(true);
    expect(userDoc.email).toBe('student@example.com');
    expect(userDoc.passwordHash).toBe('$2a$12$existinghash');
    expect(userDoc.isAdmin).toBeUndefined();

    // Validation should not even query Subrole for self-service profile updates
    expect(Subrole.findOne).not.toHaveBeenCalled();

    // Response reflects unchanged privileged fields
    expect(res.body.data.user.subroles).toEqual([]);
    expect(res.body.data.user.role).toBe('student');
    expect(res.body.data.user.permissions).toEqual(['read:projects']);
  });

  test('allows legitimate profile updates including skills, profileImageUrl, and preferences', async () => {
    const userDoc = makeUserDoc();
    User.findById.mockResolvedValue(userDoc);
    User.findOne.mockResolvedValue(null);

    const res = await request(createApp())
      .put('/api/users/profile')
      .set('Authorization', 'Bearer student-token')
      .send({
        firstName: 'Grace',
        lastName: 'Hopper',
        department: 'Computer Science',
        phone: '+919876543210',
        bio: 'Compiler and robotics enthusiast',
        skills: ['C++', 'ROS2'],
        profileImageUrl: 'https://res.cloudinary.com/demo/image/upload/avatar.png',
        preferences: {
          theme: 'dark',
          notifications: { email: false },
        },
      });

    expect(res.status).toBe(200);
    expect(userDoc.save).toHaveBeenCalledTimes(1);
    expect(userDoc.firstName).toBe('Grace');
    expect(userDoc.lastName).toBe('Hopper');
    expect(userDoc.department).toBe('Computer Science');
    expect(userDoc.phone).toBe('+919876543210');
    expect(userDoc.bio).toBe('Compiler and robotics enthusiast');
    expect(userDoc.skills).toEqual(['C++', 'ROS2']);
    expect(userDoc.profileImageUrl).toBe('https://res.cloudinary.com/demo/image/upload/avatar.png');
    expect(userDoc.preferences).toEqual({
      theme: 'dark',
      notifications: { email: false },
    });
  });

  test('preserves academic year lock once academicStartYear is already set', async () => {
    const userDoc = makeUserDoc({ academicStartYear: 2024, yearOfStudy: 2 });
    User.findById.mockResolvedValue(userDoc);

    const currentAcademicStartYear = getAcademicStartYear();
    const res = await request(createApp())
      .put('/api/users/profile')
      .set('Authorization', 'Bearer student-token')
      .send({
        firstName: 'Grace',
        academicStartYear: currentAcademicStartYear,
        yearOfStudy: 1,
      });

    expect(res.status).toBe(200);
    expect(userDoc.firstName).toBe('Grace');
    expect(userDoc.academicStartYear).toBe(2024);
    expect(userDoc.yearOfStudy).toBe(2);
  });
});
