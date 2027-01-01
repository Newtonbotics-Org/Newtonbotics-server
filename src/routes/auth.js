const express = require('express');
const crypto = require('crypto');
const { body, validationResult } = require('express-validator');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { getRedisClient } = require('../config/redis');
const isRedisEnabled = () => process.env.REDIS_ENABLED === 'true';
const User = require('../models/User');
const { asyncHandler, ApiError, validationErrorHandler, conflictErrorHandler, authenticationErrorHandler, authorizationErrorHandler } = require('../middleware/errorHandler');
const { verifyToken, authRateLimit } = require('../middleware/auth');
const { requireTurnstile } = require('../utils/turnstile');
const {
  rejectHoneypot,
  loginIpLimiter,
  loginAccountLimiter,
  registerLimiter,
  otpRequestLimiter,
  otpVerifyLimiter,
  passwordResetLimiter,
} = require('../utils/botProtection');
const { validateAndNormalizeEmail } = require('../utils/contactValidation');
const logger = require('../utils/logger');
const { sendPasswordResetEmail, sendPasswordResetOtpEmail } = require('../services/emailService');
const RoleApproval = require('../models/RoleApproval');
const { isValidAcademicYearSelection } = require('../services/academicYearService');
const {
  createRefreshSession,
  rotateRefreshSession,
  revokeSessionByToken,
  revokeAllUserSessions,
} = require('../services/refreshSessionService');

const router = express.Router();
router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

// Validation rules
const registerValidation = [
  body('email')
    .isEmail()
    .normalizeEmail()
    .withMessage('Please provide a valid email address')
    .isLength({ max: 255 })
    .withMessage('Email cannot exceed 255 characters'),
  
  body('password')
    .isLength({ min: 8 })
    .withMessage('Password must be at least 8 characters long')
    .matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]/)
    .withMessage('Password must contain at least one uppercase letter, one lowercase letter, one number, and one special character'),
  
  body('firstName')
    .trim()
    .isLength({ min: 2, max: 100 })
    .withMessage('First name must be between 2 and 100 characters')
    .matches(/^[a-zA-Z\s\-']+$/)
    .withMessage('First name can only contain letters, spaces, hyphens, and apostrophes'),
  
  body('lastName')
    .trim()
    .isLength({ min: 2, max: 100 })
    .withMessage('Last name must be between 2 and 100 characters')
    .matches(/^[a-zA-Z\s\-']+$/)
    .withMessage('Last name can only contain letters, spaces, hyphens, and apostrophes'),
  
  body('role')
    .optional()
    .isIn(['student', 'team_member', 'mentor', 'researcher', 'community'])
    .withMessage('Invalid role specified'),
  
  body('studentId')
    .optional()
    .trim()
    .isLength({ max: 50 })
    .withMessage('Student ID cannot exceed 50 characters'),
  
  body('department')
    .optional()
    .trim()
    .isLength({ max: 100 })
    .withMessage('Department cannot exceed 100 characters'),
  
  body('yearOfStudy')
    .optional()
    .isInt({ min: 1, max: 8 })
    .withMessage('Year of study must be between 1 and 8'),

  body('academicStartYear')
    .optional()
    .isInt({ min: 2000, max: 2100 })
    .withMessage('Academic start year must be between 2000 and 2100'),

  body().custom((_, { req }) => {
    if ((req.body.role || 'student') !== 'student') return true;
    if (!isValidAcademicYearSelection(req.body.yearOfStudy, req.body.academicStartYear)) {
      throw new Error('A valid academic year and academic start year are required for students');
    }
    return true;
  }),
  
  body('phone')
    .optional()
    .trim()
    .matches(/^[+]?[1-9][\d]{0,15}$/)
    .withMessage('Please provide a valid phone number'),
];

const loginValidation = [
  body('email')
    .isEmail()
    .normalizeEmail()
    .withMessage('Please provide a valid email address'),
  
  body('password')
    .notEmpty()
    .withMessage('Password is required'),
  
  body('desiredRole')
    .optional()
    .isIn(['student', 'team_member', 'mentor', 'researcher', 'community', 'admin'])
    .withMessage('Invalid desired role specified'),
];

const forgotPasswordValidation = [
  body('email')
    .isEmail()
    .normalizeEmail()
    .withMessage('Please provide a valid email address'),
];

const resetPasswordValidation = [
  body('token')
    .notEmpty()
    .withMessage('Reset token is required'),
  
  body('newPassword')
    .isLength({ min: 8 })
    .withMessage('Password must be at least 8 characters long')
    .matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]/)
    .withMessage('Password must contain at least one uppercase letter, one lowercase letter, one number, and one special character'),
];

// OTP-based reset validations
const sendOtpValidation = [
  body('email')
    .isEmail()
    .normalizeEmail()
    .withMessage('Please provide a valid email address'),
];

const verifyOtpValidation = [
  body('email')
    .isEmail()
    .normalizeEmail()
    .withMessage('Please provide a valid email address'),
  body('otp')
    .isLength({ min: 6, max: 6 })
    .withMessage('OTP must be 6 digits')
    .matches(/^\d{6}$/)
    .withMessage('OTP must be numeric'),
  body('otpToken')
    .optional()
    .isString(),
];

const resetWithTokenValidation = [
  body('token')
    .notEmpty()
    .withMessage('Reset token is required'),
  body('newPassword')
    .isLength({ min: 8 })
    .withMessage('Password must be at least 8 characters long')
    .matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]/)
    .withMessage('Password must contain at least one uppercase letter, one lowercase letter, one number, and one special character'),
];

const changePasswordValidation = [
  body('currentPassword')
    .notEmpty()
    .withMessage('Current password is required'),
  body('newPassword')
    .isLength({ min: 8 })
    .withMessage('Password must be at least 8 characters long')
    .matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]/)
    .withMessage('Password must contain at least one uppercase letter, one lowercase letter, one number, and one special character'),
];

// @route   POST /api/auth/register
// @desc    Register a new user
// @access  Public
router.post('/register', registerLimiter, rejectHoneypot(), requireTurnstile(), registerValidation, asyncHandler(async (req, res) => {
  // Check for validation errors
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    throw validationErrorHandler(errors);
  }

  const emailCheck = validateAndNormalizeEmail(req.body.email);
  if (!emailCheck.valid) {
    throw new ApiError(400, emailCheck.error);
  }

  const {
    email,
    password,
    firstName,
    lastName,
    role = 'student',
    studentId,
    department,
    yearOfStudy,
    academicStartYear,
    phone
  } = req.body;

  // Check if user already exists
  const existingUser = await User.findOne({ email });
  if (existingUser) {
    throw conflictErrorHandler('User with this email already exists');
  }

  // Check if student ID is already taken
  if (studentId) {
    const existingStudentId = await User.findOne({ studentId });
    if (existingStudentId) {
      throw conflictErrorHandler('Student ID is already taken');
    }
  }

  // Validate requested role against pre-approvals
  let assignedRole = role || 'student';
  let roleAdjusted = false;
  const requestedRole = role;
  if (assignedRole && assignedRole !== 'student') {
    const approval = await RoleApproval.findOne({ email: email.toLowerCase(), isActive: true });
    if (!approval || !approval.allowedRoles.includes(assignedRole)) {
      assignedRole = 'student';
      roleAdjusted = true;
    }
  }

  if (assignedRole === 'student' && !isValidAcademicYearSelection(yearOfStudy, academicStartYear)) {
    throw new ApiError(400, 'A valid academic year and academic start year are required for student registration');
  }

  // Create new user
  const user = new User({
    email,
    passwordHash: password, // Will be hashed by pre-save middleware
    firstName,
    lastName,
    role: assignedRole,
    studentId,
    department,
    yearOfStudy,
    academicStartYear,
    phone
  });

  await user.save();

  // Generate tokens
  const accessToken = user.generateAuthToken();
  const refreshToken = user.generateRefreshToken();

  await createRefreshSession({ userId: user._id, refreshToken, req });

  // Store refresh token hash only when Redis is enabled
  if (isRedisEnabled()) {
    const redisClient = getRedisClient();
    const refreshTokenHash = await bcrypt.hash(refreshToken, 10);
    await redisClient.setEx(
      `refresh_token:${user._id}`,
      parseInt(process.env.JWT_REFRESH_EXPIRES_IN) || 7 * 24 * 60 * 60, // 7 days
      refreshTokenHash
    );
  }

  // Log successful registration
  logger.logAuth('user_registration', user._id, true, {
    email: user.email,
    role: user.role,
    ip: req.ip
  });

  // Send response
  res.status(201).json({
    success: true,
    message: roleAdjusted
      ? `User registered successfully. Requested role '${requestedRole}' is not pre-approved; assigned 'student'.`
      : 'User registered successfully',
    data: {
      user: {
        id: user._id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        studentId: user.studentId,
        department: user.department,
        yearOfStudy: user.yearOfStudy,
        phone: user.phone,
        isActive: user.isActive,
        emailVerified: user.emailVerified,
        createdAt: user.createdAt
      },
      tokens: {
        accessToken,
        refreshToken,
        expiresIn: process.env.JWT_EXPIRES_IN || '24h'
      },
      roleNotice: roleAdjusted ? {
        requestedRole,
        assignedRole: user.role,
        message: 'Your requested role is not pre-approved. You have been registered as a student. An admin can update your role later.'
      } : undefined
    }
  });
}));

// @route   POST /api/auth/login
// @desc    Authenticate user & get token
// @access  Public
router.post('/login', loginIpLimiter, loginAccountLimiter, loginValidation, asyncHandler(async (req, res) => {
  // Check for validation errors
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    throw validationErrorHandler(errors);
  }

  const { email, password, desiredRole } = req.body;

  // Find user by email
  const user = await User.findOne({ email }).select('+passwordHash');
  if (!user) {
    throw authenticationErrorHandler('Invalid email or password');
  }

  // Check if user is active (only reject explicitly deactivated accounts)
  if (user.isActive === false) {
    throw authorizationErrorHandler('Account is deactivated. Please contact administrator.');
  }

  // Check password
  const isPasswordValid = await user.comparePassword(password);
  if (!isPasswordValid) {
    // Log failed login attempt
    logger.logAuth('login_attempt', user._id, false, {
      email: user.email,
      ip: req.ip,
      reason: 'invalid_password'
    });
    throw authenticationErrorHandler('Invalid email or password');
  }

  // Update last login
  await user.updateLastLogin();

  // Optional desired role check (no auto-upgrade, only notice)
  let roleNotice;
  if (desiredRole && desiredRole !== user.role) {
    const approval = await RoleApproval.findOne({ email: user.email.toLowerCase(), isActive: true });
    if (!approval || !approval.allowedRoles.includes(desiredRole)) {
      roleNotice = {
        requestedRole: desiredRole,
        assignedRole: user.role,
        message: `Requested role '${desiredRole}' is not pre-approved. Continuing as '${user.role}'. Please log in as student or contact admin.`
      };
    } else {
      roleNotice = {
        requestedRole: desiredRole,
        assignedRole: user.role,
        message: `Requested role '${desiredRole}' is approved but not yet assigned to your account. Continuing as '${user.role}'. An admin can update your role.`
      };
    }
  }

  // Generate tokens
  const accessToken = user.generateAuthToken();
  const refreshToken = user.generateRefreshToken();

  await createRefreshSession({ userId: user._id, refreshToken, req });

  if (isRedisEnabled()) {
    const redisClient = getRedisClient();
    const refreshTokenHash = await bcrypt.hash(refreshToken, 10);
    await redisClient.setEx(
      `refresh_token:${user._id}`,
      parseInt(process.env.JWT_REFRESH_EXPIRES_IN) || 7 * 24 * 60 * 60, // 7 days
      refreshTokenHash
    );
  }

  // Log successful login
  logger.logAuth('login_success', user._id, true, {
    email: user.email,
    role: user.role,
    ip: req.ip
  });

  // Get all projects where user is involved (as leader, mentor, or member)
  const projectsInvolvement = {
    total: 0,
    ledProjectsCount: 0,
    mentoredProjectsCount: 0,
    memberProjectsCount: 0,
    projects: []
  };

  try {
    const Project = require('../models/Project');
    const userId = user._id;

    // Find all projects where user is involved
    const [ledProjects, mentoredProjects, memberProjects] = await Promise.all([
      // Projects where user is team leader
      Project.find({ teamLeaderId: userId })
        .select('_id title status category teamLeaderId')
        .lean(),
      // Projects where user is mentor
      Project.find({ mentorId: userId })
        .select('_id title status category mentorId')
        .lean(),
      // Projects where user is a team member
      Project.find({ 'teamMembers.userId': userId })
        .select('_id title status category teamMembers')
        .lean()
    ]);

    // Process led projects
    ledProjects.forEach(project => {
      projectsInvolvement.projects.push({
        projectId: project._id,
        title: project.title,
        status: project.status,
        category: project.category,
        role: 'leader',
        roleDisplay: 'Team Leader'
      });
      projectsInvolvement.ledProjectsCount++;
    });

    // Process mentored projects (avoid duplicates if user is both leader and mentor)
    mentoredProjects.forEach(project => {
      const existing = projectsInvolvement.projects.find(p => p.projectId.toString() === project._id.toString());
      if (!existing) {
        projectsInvolvement.projects.push({
          projectId: project._id,
          title: project.title,
          status: project.status,
          category: project.category,
          role: 'mentor',
          roleDisplay: 'Mentor'
        });
        projectsInvolvement.mentoredProjectsCount++;
      } else {
        // User is both leader and mentor
        existing.role = 'leader_mentor';
        existing.roleDisplay = 'Team Leader & Mentor';
      }
    });

    // Process member projects (avoid duplicates)
    memberProjects.forEach(project => {
      const memberInfo = project.teamMembers.find(m => 
        m.userId && m.userId.toString() === userId.toString()
      );
      
      if (memberInfo) {
        const existing = projectsInvolvement.projects.find(p => p.projectId.toString() === project._id.toString());
        if (!existing) {
          projectsInvolvement.projects.push({
            projectId: project._id,
            title: project.title,
            status: project.status,
            category: project.category,
            role: 'member',
            roleDisplay: memberInfo.role || 'Team Member',
            memberRole: memberInfo.role || 'Team Member'
          });
          projectsInvolvement.memberProjectsCount++;
        } else {
          // User has multiple roles in this project
          if (existing.role === 'leader') {
            existing.role = 'leader_member';
            existing.roleDisplay = `Team Leader & ${memberInfo.role || 'Member'}`;
          } else if (existing.role === 'mentor') {
            existing.role = 'mentor_member';
            existing.roleDisplay = `Mentor & ${memberInfo.role || 'Member'}`;
          }
        }
      }
    });

    projectsInvolvement.total = projectsInvolvement.projects.length;
  } catch (error) {
    logger.warn('Failed to fetch project involvement during login:', error);
  }

  // Send response
  res.json({
    success: true,
    message: 'Login successful',
    data: {
      user: {
        id: user._id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        subroles: user.subroles || [],
        studentId: user.studentId,
        department: user.department,
        yearOfStudy: user.yearOfStudy,
        phone: user.phone,
        isActive: user.isActive,
        emailVerified: user.emailVerified,
        permissions: user.permissions,
        lastLogin: user.lastLogin,
        // Include project involvement info
        ...(projectsInvolvement.total > 0 && {
          projectsInvolvement: {
            total: projectsInvolvement.total,
            ledProjectsCount: projectsInvolvement.ledProjectsCount,
            mentoredProjectsCount: projectsInvolvement.mentoredProjectsCount,
            memberProjectsCount: projectsInvolvement.memberProjectsCount,
            projects: projectsInvolvement.projects
          }
        })
      },
      tokens: {
        accessToken,
        refreshToken,
        expiresIn: process.env.JWT_EXPIRES_IN || '24h'
      },
      roleNotice
    }
  });
}));

// @route   POST /api/auth/refresh
// @desc    Refresh access token
// @access  Public
router.post('/refresh', authRateLimit, asyncHandler(async (req, res) => {
  const { refreshToken } = req.body;

  if (!refreshToken) {
    throw authenticationErrorHandler('Refresh token is required');
  }

  try {
    // Verify refresh token
    const decoded = jwt.verify(refreshToken, process.env.JWT_SECRET);

    if (decoded.type !== 'refresh') {
      throw authenticationErrorHandler('Invalid token type');
    }

    // If Redis is enabled, optionally validate against stored hash
    if (isRedisEnabled()) {
      const redisClient = getRedisClient();
      const storedTokenHash = await redisClient.get(`refresh_token:${decoded.sub}`);
      if (!storedTokenHash) {
        throw authenticationErrorHandler('Refresh token not found or expired');
      }
      const isValidToken = await bcrypt.compare(refreshToken, storedTokenHash);
      if (!isValidToken) {
        throw authenticationErrorHandler('Invalid refresh token');
      }
    }

    // Get user
    const user = await User.findById(decoded.sub);
    if (!user || user.isActive === false) {
      throw authenticationErrorHandler('User not found or inactive');
    }

    const rotated = await rotateRefreshSession({ refreshToken, decoded, user, req });
    if (!rotated.ok) {
      return res.status(rotated.status || 401).json({
        success: false,
        code: rotated.code || 'REFRESH_FAILED',
        message: rotated.message || 'Refresh failed',
      });
    }

    const newAccessToken = rotated.accessToken;
    const newRefreshToken = rotated.refreshToken;

    if (isRedisEnabled()) {
      const redisClient = getRedisClient();
      const newRefreshTokenHash = await bcrypt.hash(newRefreshToken, 10);
      await redisClient.setEx(
        `refresh_token:${user._id}`,
        parseInt(process.env.JWT_REFRESH_EXPIRES_IN) || 7 * 24 * 60 * 60, // 7 days
        newRefreshTokenHash
      );
    }

    // Log token refresh
    logger.logAuth('token_refresh', user._id, true, {
      email: user.email,
      ip: req.ip
    });

    res.json({
      success: true,
      message: 'Token refreshed successfully',
      data: {
        tokens: {
          accessToken: newAccessToken,
          refreshToken: newRefreshToken,
          expiresIn: process.env.JWT_EXPIRES_IN || '24h'
        }
      }
    });

  } catch (error) {
    if (error.name === 'JsonWebTokenError') {
      throw authenticationErrorHandler('Invalid refresh token');
    }
    if (error.name === 'TokenExpiredError') {
      throw authenticationErrorHandler('Refresh token expired');
    }
    throw error;
  }
}));

// @route   POST /api/auth/logout
// @desc    Logout user (blacklist tokens)
// @access  Private
router.post('/logout', asyncHandler(async (req, res) => {
  const { refreshToken } = req.body;

  if (!refreshToken) {
    throw new Error('Refresh token is required');
  }

  try {
    // Verify refresh token to get user ID
    const decoded = jwt.verify(refreshToken, process.env.JWT_SECRET);
    
    if (decoded.type !== 'refresh') {
      throw new Error('Invalid token type');
    }

    await revokeSessionByToken(refreshToken, 'user_logout');

    if (isRedisEnabled()) {
      const redisClient = getRedisClient();
      await redisClient.del(`refresh_token:${decoded.sub}`);
      if (req.headers.authorization) {
        const accessToken = req.headers.authorization.substring(7);
        await redisClient.setEx(
          `blacklist:${accessToken}`,
          parseInt(process.env.JWT_EXPIRES_IN) || 24 * 60 * 60,
          'revoked'
        );
      }
    }

    // Log logout
    logger.logAuth('user_logout', decoded.sub, true, {
      ip: req.ip
    });

    res.json({
      success: true,
      message: 'Logged out successfully'
    });

  } catch (error) {
    if (error.name === 'JsonWebTokenError') {
      throw new Error('Invalid refresh token');
    }
    if (error.name === 'TokenExpiredError') {
      throw new Error('Refresh token expired');
    }
    throw error;
  }
}));

// @route   POST /api/auth/forgot-password
// @desc    Send password reset email
// @access  Public
router.post('/forgot-password', otpRequestLimiter, rejectHoneypot(), requireTurnstile(), forgotPasswordValidation, asyncHandler(async (req, res) => {
  // Check for validation errors
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    throw validationErrorHandler(errors);
  }

  const { email } = req.body;

  // Find user by email
  const user = await User.findOne({ email });
  if (!user) {
    // Don't reveal if user exists or not
    return res.json({
      success: true,
      message: 'If an account with that email exists, a password reset link has been sent'
    });
  }

  // Generate reset token
  const resetToken = jwt.sign(
    { sub: user._id, type: 'password_reset' },
    process.env.JWT_SECRET,
    { expiresIn: '1h' }
  );

  if (isRedisEnabled()) {
    const redisClient = getRedisClient();
    const resetTokenHash = await bcrypt.hash(resetToken, 10);
    await redisClient.setEx(
      `password_reset:${user._id}`,
      3600,
      resetTokenHash
    );
  }

  // Send password reset email (logs if SMTP not configured)
  await sendPasswordResetEmail({ email: user.email, token: resetToken });

  // Log password reset request
  logger.logAuth('password_reset_request', user._id, true, {
    email: user.email,
    ip: req.ip
  });

  res.json({
    success: true,
    message: 'If an account with that email exists, a password reset link has been sent'
  });
}));

// @route   POST /api/auth/reset-password
// @desc    Reset password with token
// @access  Public
router.post('/reset-password', passwordResetLimiter, resetPasswordValidation, asyncHandler(async (req, res) => {
  // Check for validation errors
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    throw validationErrorHandler(errors);
  }

  const { token, newPassword } = req.body;

  try {
    // Verify reset token
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    
    if (decoded.type !== 'password_reset') {
      throw new Error('Invalid token type');
    }

    if (isRedisEnabled()) {
      const redisClient = getRedisClient();
      const storedTokenHash = await redisClient.get(`password_reset:${decoded.sub}`);
      if (!storedTokenHash) {
        throw new Error('Reset token not found or expired');
      }
      const isValidToken = await bcrypt.compare(token, storedTokenHash);
      if (!isValidToken) {
        throw new Error('Invalid reset token');
      }
    }

    // Get user
    const user = await User.findById(decoded.sub);
    if (!user || user.isActive === false) {
      throw new Error('User not found or inactive');
    }

    // Update password
    user.passwordHash = newPassword; // Will be hashed by pre-save middleware
    await user.save();

    if (isRedisEnabled()) {
      const redisClient = getRedisClient();
      await redisClient.del(`password_reset:${user._id}`);
    }

    // Log password reset
    logger.logAuth('password_reset_success', user._id, true, {
      email: user.email,
      ip: req.ip
    });

    res.json({
      success: true,
      message: 'Password reset successfully'
    });

  } catch (error) {
    if (error.name === 'JsonWebTokenError') {
      throw new Error('Invalid reset token');
    }
    if (error.name === 'TokenExpiredError') {
      throw new Error('Reset token expired');
    }
    throw error;
  }
}));

const OTP_TTL_SECONDS = 600;
const OTP_MAX_ATTEMPTS = 5;
const OTP_REQUEST_WINDOW_MS = 60 * 60 * 1000;
const OTP_MAX_REQUESTS_PER_WINDOW = 5;
const OTP_VERIFY_WINDOW_MS = 15 * 60 * 1000;
const OTP_MAX_VERIFY_ATTEMPTS_PER_WINDOW = 15;
const GENERIC_OTP_SENT_MESSAGE = 'If an account with that email exists, an OTP has been sent to your email address';
const GENERIC_OTP_INVALID_MESSAGE = 'Invalid or expired OTP';

const inMemoryRateBuckets = new Map();

function checkInMemoryRateLimit(key, maxCount, windowMs, now = Date.now()) {
  if (inMemoryRateBuckets.size > 5000) {
    for (const [bucketKey, bucket] of inMemoryRateBuckets.entries()) {
      if (bucket.resetAt <= now) {
        inMemoryRateBuckets.delete(bucketKey);
      }
    }
  }
  const existing = inMemoryRateBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    inMemoryRateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (existing.count >= maxCount) {
    return false;
  }
  existing.count += 1;
  return true;
}

// @route   POST /api/auth/forgot-password-otp
// @desc    Send 6-digit OTP for password reset
// @access  Public
router.post('/forgot-password-otp', otpRequestLimiter, rejectHoneypot(), requireTurnstile(), sendOtpValidation, asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    throw validationErrorHandler(errors);
  }

  const { email } = req.body;
  const now = Date.now();
  const clientIp = req.ip || 'unknown';

  if (isRedisEnabled()) {
    const redisClient = getRedisClient();
    const emailKey = `otp_req:${email}`;
    const ipKey = `otp_req_ip:${clientIp}`;
    const [emailCount, ipCount] = await Promise.all([
      redisClient.incr(emailKey),
      redisClient.incr(ipKey),
    ]);
    if (emailCount === 1) await redisClient.expire(emailKey, 3600);
    if (ipCount === 1) await redisClient.expire(ipKey, 3600);
    if (emailCount > OTP_MAX_REQUESTS_PER_WINDOW || ipCount > OTP_MAX_REQUESTS_PER_WINDOW * 3) {
      return res.status(429).json({ success: false, message: 'Too many OTP requests. Try again later.' });
    }
  } else {
    const emailAllowed = checkInMemoryRateLimit(`otp_req:${email}`, OTP_MAX_REQUESTS_PER_WINDOW, OTP_REQUEST_WINDOW_MS, now);
    const ipAllowed = checkInMemoryRateLimit(`otp_req_ip:${clientIp}`, OTP_MAX_REQUESTS_PER_WINDOW * 3, OTP_REQUEST_WINDOW_MS, now);
    if (!emailAllowed || !ipAllowed) {
      return res.status(429).json({ success: false, message: 'Too many OTP requests. Try again later.' });
    }
  }

  const user = await User.findOne({ email }).select(
    '+passwordResetOtp.requestCount +passwordResetOtp.requestWindowStart'
  );
  if (!user || user.isActive === false) {
    return res.json({ success: true, message: GENERIC_OTP_SENT_MESSAGE });
  }

  if (!isRedisEnabled()) {
    const prevWindowStart = user.passwordResetOtp?.requestWindowStart
      ? new Date(user.passwordResetOtp.requestWindowStart).getTime()
      : 0;
    const inSameWindow = prevWindowStart > 0 && now - prevWindowStart < OTP_REQUEST_WINDOW_MS;
    const nextRequestCount = inSameWindow ? (user.passwordResetOtp?.requestCount || 0) + 1 : 1;

    if (nextRequestCount > OTP_MAX_REQUESTS_PER_WINDOW) {
      return res.status(429).json({ success: false, message: 'Too many OTP requests. Try again later.' });
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    const otpHash = await bcrypt.hash(otp, 10);
    const expiresAt = new Date(now + OTP_TTL_SECONDS * 1000);
    const windowStart = inSameWindow ? new Date(prevWindowStart) : new Date(now);

    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          'passwordResetOtp.hash': otpHash,
          'passwordResetOtp.expiresAt': expiresAt,
          'passwordResetOtp.attempts': 0,
          'passwordResetOtp.requestCount': nextRequestCount,
          'passwordResetOtp.requestWindowStart': windowStart,
        },
      }
    );

    await sendPasswordResetOtpEmail({ email: user.email, otp });
    logger.logAuth('password_reset_otp_sent', user._id, true, { email: user.email, ip: req.ip });
    return res.json({ success: true, message: GENERIC_OTP_SENT_MESSAGE });
  }

  const otp = crypto.randomInt(100000, 1000000).toString();
  const redisClient = getRedisClient();
  const otpHash = await bcrypt.hash(otp, 10);
  await redisClient.setEx(`password_reset_otp:${user._id}`, OTP_TTL_SECONDS, otpHash);
  await redisClient.del(`password_reset_otp_attempts:${user._id}`);
  await sendPasswordResetOtpEmail({ email: user.email, otp });
  logger.logAuth('password_reset_otp_sent', user._id, true, { email: user.email, ip: req.ip });
  return res.json({ success: true, message: GENERIC_OTP_SENT_MESSAGE });
}));

// @route   POST /api/auth/verify-reset-otp
// @desc    Verify OTP and issue short-lived reset token
// @access  Public
router.post('/verify-reset-otp', otpVerifyLimiter, verifyOtpValidation, asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    throw validationErrorHandler(errors);
  }

  const { email, otp } = req.body;
  const now = Date.now();
  const clientIp = req.ip || 'unknown';

  if (isRedisEnabled()) {
    const redisClient = getRedisClient();
    const verifyIpKey = `otp_verify_ip:${clientIp}`;
    const ipAttempts = await redisClient.incr(verifyIpKey);
    if (ipAttempts === 1) await redisClient.expire(verifyIpKey, 900);
    if (ipAttempts > OTP_MAX_VERIFY_ATTEMPTS_PER_WINDOW) {
      return res.status(429).json({ success: false, message: 'Too many OTP verification attempts. Try again later.' });
    }
  } else {
    const ipAllowed = checkInMemoryRateLimit(`otp_verify_ip:${clientIp}`, OTP_MAX_VERIFY_ATTEMPTS_PER_WINDOW, OTP_VERIFY_WINDOW_MS, now);
    if (!ipAllowed) {
      return res.status(429).json({ success: false, message: 'Too many OTP verification attempts. Try again later.' });
    }
  }

  const user = await User.findOne({ email }).select(
    '+passwordResetOtp.hash +passwordResetOtp.expiresAt +passwordResetOtp.attempts'
  );
  if (!user || user.isActive === false) {
    throw new ApiError(400, GENERIC_OTP_INVALID_MESSAGE);
  }

  if (isRedisEnabled()) {
    const redisClient = getRedisClient();
    const otpKey = `password_reset_otp:${user._id}`;
    const attemptsKey = `password_reset_otp_attempts:${user._id}`;
    const [storedHash, currentAttemptsRaw] = await Promise.all([
      redisClient.get(otpKey),
      redisClient.get(attemptsKey),
    ]);

    if (!storedHash) {
      throw new ApiError(400, GENERIC_OTP_INVALID_MESSAGE);
    }

    const currentAttempts = Number(currentAttemptsRaw || 0);
    if (currentAttempts >= OTP_MAX_ATTEMPTS) {
      await Promise.all([redisClient.del(otpKey), redisClient.del(attemptsKey)]);
      throw new ApiError(429, 'Too many invalid OTP attempts. Please request a new OTP.');
    }

    const ok = await bcrypt.compare(otp, storedHash);
    if (!ok) {
      const nextAttempts = await redisClient.incr(attemptsKey);
      if (nextAttempts === 1) {
        await redisClient.expire(attemptsKey, OTP_TTL_SECONDS);
      }
      if (nextAttempts >= OTP_MAX_ATTEMPTS) {
        await Promise.all([redisClient.del(otpKey), redisClient.del(attemptsKey)]);
        throw new ApiError(429, 'Too many invalid OTP attempts. Please request a new OTP.');
      }
      throw new ApiError(400, GENERIC_OTP_INVALID_MESSAGE);
    }

    await Promise.all([redisClient.del(otpKey), redisClient.del(attemptsKey)]);
  } else {
    const otpState = user.passwordResetOtp;
    if (!otpState?.hash || !otpState?.expiresAt || new Date(otpState.expiresAt).getTime() <= now) {
      if (otpState?.hash || otpState?.expiresAt) {
        await User.updateOne(
          { _id: user._id },
          { $unset: { 'passwordResetOtp.hash': '', 'passwordResetOtp.expiresAt': '' }, $set: { 'passwordResetOtp.attempts': 0 } }
        );
      }
      throw new ApiError(400, GENERIC_OTP_INVALID_MESSAGE);
    }

    const currentAttempts = Number(otpState.attempts || 0);
    if (currentAttempts >= OTP_MAX_ATTEMPTS) {
      await User.updateOne(
        { _id: user._id },
        { $unset: { 'passwordResetOtp.hash': '', 'passwordResetOtp.expiresAt': '' }, $set: { 'passwordResetOtp.attempts': 0 } }
      );
      throw new ApiError(429, 'Too many invalid OTP attempts. Please request a new OTP.');
    }

    const ok = await bcrypt.compare(otp, otpState.hash);
    if (!ok) {
      const nextAttempts = currentAttempts + 1;
      if (nextAttempts >= OTP_MAX_ATTEMPTS) {
        await User.updateOne(
          { _id: user._id },
          { $unset: { 'passwordResetOtp.hash': '', 'passwordResetOtp.expiresAt': '' }, $set: { 'passwordResetOtp.attempts': 0 } }
        );
        throw new ApiError(429, 'Too many invalid OTP attempts. Please request a new OTP.');
      }
      await User.updateOne(
        { _id: user._id },
        { $set: { 'passwordResetOtp.attempts': nextAttempts } }
      );
      throw new ApiError(400, GENERIC_OTP_INVALID_MESSAGE);
    }

    const resetJti = crypto.randomUUID();
    await User.updateOne(
      { _id: user._id },
      {
        $unset: { 'passwordResetOtp.hash': '', 'passwordResetOtp.expiresAt': '' },
        $set: {
          'passwordResetOtp.attempts': 0,
          'passwordResetOtp.resetTokenJti': resetJti,
          'passwordResetOtp.resetTokenExpiresAt': new Date(Date.now() + 15 * 60 * 1000),
        },
      }
    );

    const token = jwt.sign(
      { sub: user._id, type: 'password_reset_otp', jti: resetJti },
      process.env.JWT_SECRET,
      { expiresIn: '15m' }
    );

    logger.logAuth('password_reset_otp_verified', user._id, true, { email: user.email, ip: req.ip });
    return res.json({ success: true, data: { token }, message: 'OTP verified' });
  }

  // Issue a short-lived reset token (15 minutes) for Redis mode
  const token = jwt.sign(
    { sub: user._id, type: 'password_reset_otp', jti: crypto.randomUUID() },
    process.env.JWT_SECRET,
    { expiresIn: '15m' }
  );

  logger.logAuth('password_reset_otp_verified', user._id, true, { email: user.email, ip: req.ip });

  res.json({ success: true, data: { token }, message: 'OTP verified' });
}));

// @route   POST /api/auth/reset-password-otp
// @desc    Reset password using short-lived token from OTP verification
// @access  Public
router.post('/reset-password-otp', passwordResetLimiter, resetWithTokenValidation, asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    throw validationErrorHandler(errors);
  }

  const { token, newPassword } = req.body;

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (decoded.type !== 'password_reset_otp' || typeof decoded.jti !== 'string' || !decoded.jti) {
      throw new ApiError(400, 'Invalid reset token');
    }

    const user = await User.findById(decoded.sub);
    if (!user || user.isActive === false) {
      throw new ApiError(400, 'User not found or inactive');
    }

    if (isRedisEnabled()) {
      const redisClient = getRedisClient();
      const nowSec = Math.floor(Date.now() / 1000);
      const ttlSeconds = Math.max(1, (decoded.exp || nowSec + 900) - nowSec);
      const consumed = await redisClient.set(`blacklist:reset_otp_jti:${decoded.jti}`, '1', {
        NX: true,
        EX: ttlSeconds,
      });
      if (!consumed) {
        throw new ApiError(400, 'Reset token has already been used');
      }
    } else {
      const consumed = await User.findOneAndUpdate(
        {
          _id: user._id,
          isActive: { $ne: false },
          'passwordResetOtp.resetTokenJti': decoded.jti,
          'passwordResetOtp.resetTokenExpiresAt': { $gt: new Date() },
        },
        {
          $unset: {
            'passwordResetOtp.resetTokenJti': '',
            'passwordResetOtp.resetTokenExpiresAt': '',
          },
        },
        { new: true }
      );
      if (!consumed) {
        throw new ApiError(400, 'Reset token has already been used or expired');
      }
    }

    user.passwordHash = newPassword;
    await user.save();

    await revokeAllUserSessions(user._id, 'password_reset');

    if (isRedisEnabled()) {
      const redisClient = getRedisClient();
      await redisClient.del(`refresh_token:${user._id}`);
    }

    logger.logAuth('password_reset_via_otp', user._id, true, { email: user.email, ip: req.ip });

    res.json({ success: true, message: 'Password reset successfully' });

  } catch (error) {
    if (error.name === 'JsonWebTokenError') {
      throw new ApiError(400, 'Invalid reset token');
    }
    if (error.name === 'TokenExpiredError') {
      throw new ApiError(400, 'Reset token expired');
    }
    throw error;
  }
}));

// @route   POST /api/auth/change-password
// @desc    Change password (authenticated)
// @access  Private
router.post('/change-password', verifyToken, changePasswordValidation, asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    throw validationErrorHandler(errors);
  }

  const { currentPassword, newPassword } = req.body;

  // Get full user with password
  const user = await User.findById(req.user.id).select('+passwordHash');
  if (!user) {
    throw authenticationErrorHandler('User not found');
  }

  // Verify current password
  const isCurrentValid = await user.comparePassword(currentPassword);
  if (!isCurrentValid) {
    // Log failed password change attempt
    logger.logAuth('password_change_attempt', req.user.id, false, {
      ip: req.ip,
      reason: 'invalid_current_password'
    });
    throw authenticationErrorHandler('Current password is incorrect');
  }

  // Prevent reusing the same password
  const isSame = await bcrypt.compare(newPassword, user.passwordHash);
  if (isSame) {
    throw validationErrorHandler({
      array: () => [{ msg: 'New password must be different from the current password' }]
    });
  }

  // Update password
  user.passwordHash = newPassword;
  await user.save();

  await revokeAllUserSessions(user._id, 'password_changed');

  // Revoke tokens where possible
  if (isRedisEnabled()) {
    const redisClient = getRedisClient();
    // Remove stored refresh token so client must login again
    await redisClient.del(`refresh_token:${user._id}`);

    // Blacklist current access token if provided
    if (req.headers.authorization) {
      const accessToken = req.headers.authorization.substring(7);
      await redisClient.setEx(
        `blacklist:${accessToken}`,
        parseInt(process.env.JWT_EXPIRES_IN) || 24 * 60 * 60,
        'revoked'
      );
    }
  }

  // Log success
  logger.logAuth('password_change', req.user.id, true, { ip: req.ip });

  res.json({
    success: true,
    message: 'Password changed successfully. Please log in again.'
  });
}));

// @route   GET /api/auth/verify-email/:token
// @desc    Verify email address
// @access  Public
router.get('/verify-email/:token', asyncHandler(async (req, res) => {
  const { token } = req.params;

  try {
    // Verify email verification token
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    
    if (decoded.type !== 'email_verification') {
      throw new Error('Invalid token type');
    }

    // Get user
    const user = await User.findById(decoded.sub);
    if (!user) {
      throw new Error('User not found');
    }

    // Check if already verified
    if (user.emailVerified) {
      return res.json({
        success: true,
        message: 'Email already verified'
      });
    }

    // Mark email as verified
    user.emailVerified = true;
    await user.save();

    // Log email verification
    logger.logAuth('email_verification', user._id, true, {
      email: user.email
    });

    res.json({
      success: true,
      message: 'Email verified successfully'
    });

  } catch (error) {
    if (error.name === 'JsonWebTokenError') {
      throw new Error('Invalid verification token');
    }
    if (error.name === 'TokenExpiredError') {
      throw new Error('Verification token expired');
    }
    throw error;
  }
}));

// @route   GET /api/auth/me
// @desc    Get current user info
// @access  Private
router.get('/me', verifyToken, asyncHandler(async (req, res) => {
  // User info is already attached by auth middleware
  const user = req.user;

  if (!user) {
    throw authenticationErrorHandler('Authentication required. Please log in.');
  }

  // Get full user data from database
  const fullUser = await User.findById(user.id).select('-passwordHash');
  
  if (!fullUser) {
    throw new Error('User not found');
  }

  res.json({
    success: true,
    data: {
      user: {
        id: fullUser._id,
        email: fullUser.email,
        firstName: fullUser.firstName,
        lastName: fullUser.lastName,
        role: fullUser.role,
        subroles: fullUser.subroles || [],
        studentId: fullUser.studentId,
        department: fullUser.department,
        yearOfStudy: fullUser.yearOfStudy,
        phone: fullUser.phone,
        profileImageUrl: fullUser.profileImageUrl,
        bio: fullUser.bio,
        skills: fullUser.skills,
        isActive: fullUser.isActive,
        emailVerified: fullUser.emailVerified,
        permissions: fullUser.permissions,
        preferences: fullUser.preferences,
        lastLogin: fullUser.lastLogin,
        createdAt: fullUser.createdAt,
        updatedAt: fullUser.updatedAt
      }
    }
  });
}));

module.exports = router;
