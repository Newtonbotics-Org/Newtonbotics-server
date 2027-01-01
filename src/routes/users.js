const express = require('express');
const { body, validationResult, query } = require('express-validator');
const User = require('../models/User');
const PastLeader = require('../models/PastLeader');
const { 
  asyncHandler, 
  validationErrorHandler,
  authorizationErrorHandler,
  notFoundErrorHandler,
  conflictErrorHandler,
} = require('../middleware/errorHandler');
const { 
  verifyToken, 
  requireAdmin,
  isLabMember,
} = require('../middleware/auth');
const { asSafeString } = require('../utils/querySafety');
const { authenticatedReadLimiter, adminMutationLimiter } = require('../utils/botProtection');
const { revokeAllUserSessions } = require('../services/refreshSessionService');
const logger = require('../utils/logger');
const { getAcademicYearStatus, isValidAcademicYearSelection } = require('../services/academicYearService');
const Project = require('../models/Project');
const Event = require('../models/Event');
const Workshop = require('../models/Workshop');
const InternalMessage = require('../models/InternalMessage');
const NewsApplication = require('../models/NewsApplication');
const ProjectRequest = require('../models/ProjectRequest');
const { sendRoleAssignedEmail } = require('../services/emailService');
const { compareTenureDates, tenureDateValidator } = require('../utils/tenureDates');
const { applyUserSearchFilter } = require('../utils/userSearch');

const router = express.Router();
const isSameId = (a, b) => Boolean(a && b && String(a) === String(b));

// Apply authentication middleware to all routes except public endpoints we define explicitly
router.use(verifyToken);
router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  if (req.method === 'GET') {
    return authenticatedReadLimiter(req, res, next);
  }
  return adminMutationLimiter(req, res, next);
});

// Validation rules
const EDITABLE_PROFILE_FIELDS = [
  'firstName',
  'lastName',
  'studentId',
  'department',
  'yearOfStudy',
  'academicStartYear',
  'phone',
  'bio',
  'skills',
  'profileImageUrl',
  'preferences',
];

function pickEditableProfileFields(body) {
  if (!body || typeof body !== 'object') return {};
  return EDITABLE_PROFILE_FIELDS.reduce((acc, field) => {
    if (Object.prototype.hasOwnProperty.call(body, field) && body[field] !== undefined) {
      acc[field] = body[field];
    }
    return acc;
  }, {});
}

const commonProfileValidation = [
  body('firstName')
    .optional()
    .trim()
    .isLength({ min: 2, max: 100 })
    .withMessage('First name must be between 2 and 100 characters')
    .matches(/^[a-zA-Z\s\-']+$/)
    .withMessage('First name can only contain letters, spaces, hyphens, and apostrophes'),
  
  body('lastName')
    .optional()
    .trim()
    .isLength({ min: 2, max: 100 })
    .withMessage('Last name must be between 2 and 100 characters')
    .matches(/^[a-zA-Z\s\-']+$/)
    .withMessage('Last name can only contain letters, spaces, hyphens, and apostrophes'),
  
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
  
  body('phone')
    .optional()
    .trim()
    .matches(/^[+]?[1-9][\d]{0,15}$/)
    .withMessage('Please provide a valid phone number'),
  
  body('bio')
    .optional()
    .trim()
    .isLength({ max: 1000 })
    .withMessage('Bio cannot exceed 1000 characters'),
  
  body('skills')
    .optional()
    .isArray()
    .withMessage('Skills must be an array'),
  
  body('skills.*')
    .optional()
    .trim()
    .isLength({ max: 100 })
    .withMessage('Skill cannot exceed 100 characters'),
  
  body('profileImageUrl')
    .optional()
    .trim()
    .isURL({ protocols: ['http','https'], require_protocol: true })
    .withMessage('Profile image must be a valid URL'),

  body('preferences')
    .optional()
    .isObject()
    .withMessage('Preferences must be an object'),
];

const updateUserValidation = [
  ...commonProfileValidation,

  body('role')
    .optional()
    .isIn(['student', 'team_member', 'mentor', 'researcher', 'community', 'admin'])
    .withMessage('Invalid role specified'),

  body('subroles')
    .optional()
    .isArray()
    .withMessage('Subroles must be an array'),
  
  body('subroles.*')
    .optional()
    .custom(async (subroleName) => {
      const Subrole = require('../models/Subrole');
      const subrole = await Subrole.findOne({ name: subroleName, isActive: true });
      if (!subrole) {
        throw new Error('Invalid or inactive subrole');
      }
      return true;
    })
];

const updateProfileValidation = [
  ...commonProfileValidation,
  body().custom((_, { req }) => {
    const hasAcademicYear = req.body.yearOfStudy !== undefined || req.body.academicStartYear !== undefined;
    if (req.user.role !== 'student' || !hasAcademicYear) return true;
    if (!isValidAcademicYearSelection(req.body.yearOfStudy, req.body.academicStartYear)) {
      throw new Error('A valid academic year and academic start year are required');
    }
    return true;
  }),
];

const searchValidation = [
  query('q')
    .optional()
    .trim()
    .isLength({ min: 1, max: 100 })
    .withMessage('Search query must be between 1 and 100 characters'),
  
  query('role')
    .optional()
    .isIn(['student', 'team_member', 'mentor', 'researcher', 'community', 'admin'])
    .withMessage('Invalid role specified'),
  
  query('department')
    .optional()
    .trim()
    .isLength({ max: 100 })
    .withMessage('Department cannot exceed 100 characters'),
  
  query('limit')
    .optional()
    .isInt({ min: 1, max: 100 })
    .withMessage('Limit must be between 1 and 100'),
  
  query('skip')
    .optional()
    .isInt({ min: 0 })
    .withMessage('Skip must be a non-negative integer'),

  query('excludePastLeaders')
    .optional()
    .isIn(['true', 'false'])
    .withMessage('excludePastLeaders must be true or false'),

  query('pastLeadersOnly')
    .optional()
    .isIn(['true', 'false'])
    .withMessage('pastLeadersOnly must be true or false'),
];

// @route   GET /api/users/deactivated
// @desc    Get all deactivated users (any role, isActive: false)
// @access  Private (Admin)
router.get('/deactivated', requireAdmin, asyncHandler(async (req, res) => {
  const { q, role, department, skills, limit = 50, skip = 0 } = req.query;

  const searchQuery = {
    isActive: false,
  };

  applyUserSearchFilter(searchQuery, q);

  const safeRole = asSafeString(role, 50);
  if (safeRole) {
    searchQuery.role = safeRole;
  }

  const safeDepartment = asSafeString(department, 100);
  if (safeDepartment) {
    searchQuery.department = safeDepartment;
  }

  const safeSkills = (Array.isArray(skills) ? skills : typeof skills === 'string' ? [skills] : [])
    .map((s) => asSafeString(s, 60))
    .filter(Boolean);
  if (safeSkills.length > 0) {
    searchQuery.skills = { $in: safeSkills };
  }

  const users = await User.find(searchQuery)
    .select('-passwordHash')
    .limit(parseInt(limit, 10))
    .skip(parseInt(skip, 10))
    .sort({ role: 1, firstName: 1, lastName: 1 });

  const total = await User.countDocuments(searchQuery);

  logger.info(`Deactivated users search performed by ${req.user.id}`, {
    query: q,
    filters: { role, department, skills },
    results: users.length,
    total,
  });

  res.json({
    success: true,
    data: {
      users: users.map(user => ({
        id: user._id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        fullName: user.fullName,
        displayName: user.displayName,
        role: user.role,
        subroles: user.subroles || [],
        specialization: user.specialization,
        experienceYears: user.experienceYears,
        department: user.department,
        yearOfStudy: user.yearOfStudy,
        phone: user.phone,
        profileImageUrl: user.profileImageUrl,
        bio: user.bio,
        skills: user.skills || [],
        achievements: user.achievements || [],
        socialLinks: user.socialLinks || {},
        currentProjects: user.currentProjects || [],
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
        isActive: user.isActive,
      })),
      pagination: {
        total,
        limit: parseInt(limit, 10),
        skip: parseInt(skip, 10),
        hasMore: total > parseInt(skip, 10) + users.length,
      },
    },
  });
}));

// @route   GET /api/users/deactivated/team-members
// @desc    Get all deactivated team members (role: team_member, isActive: false)
// @access  Private (Admin)
router.get('/deactivated/team-members', requireAdmin, asyncHandler(async (req, res) => {
  const { q, department, skills, limit = 50, skip = 0 } = req.query;

  const searchQuery = {
    isActive: false,
    role: 'team_member',
  };

  applyUserSearchFilter(searchQuery, q);

  if (department) {
    searchQuery.department = department;
  }

  if (skills && skills.length > 0) {
    searchQuery.skills = { $in: skills };
  }

  const teamMembers = await User.find(searchQuery)
    .select('-passwordHash')
    .limit(parseInt(limit, 10))
    .skip(parseInt(skip, 10))
    .sort({ firstName: 1, lastName: 1 });

  const total = await User.countDocuments(searchQuery);

  logger.info(`Deactivated team members search performed by ${req.user.id}`, {
    query: q,
    filters: { department, skills },
    results: teamMembers.length,
    total,
  });

  res.json({
    success: true,
    data: {
      teamMembers: teamMembers.map(user => ({
        id: user._id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        fullName: user.fullName,
        displayName: user.displayName,
        role: user.role,
        subroles: user.subroles || [],
        specialization: user.specialization,
        experienceYears: user.experienceYears,
        department: user.department,
        yearOfStudy: user.yearOfStudy,
        phone: user.phone,
        profileImageUrl: user.profileImageUrl,
        bio: user.bio,
        skills: user.skills || [],
        achievements: user.achievements || [],
        socialLinks: user.socialLinks || {},
        currentProjects: user.currentProjects || [],
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
        isActive: user.isActive,
      })),
      pagination: {
        total,
        limit: parseInt(limit, 10),
        skip: parseInt(skip, 10),
        hasMore: total > parseInt(skip, 10) + teamMembers.length,
      },
    },
  });
}));

// @route   GET /api/users
// @desc    Get all users (admin only)
// @access  Private (Admin)
router.get('/', requireAdmin, searchValidation, asyncHandler(async (req, res) => {
  // Check for validation errors
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    throw validationErrorHandler(errors);
  }

  const { q, role, department, skills, limit = 20, skip = 0, excludePastLeaders, pastLeadersOnly } = req.query;

  const pastLeaderUserIds = await PastLeader.distinct('userId', {
    userId: { $exists: true, $ne: null },
  });

  if (pastLeadersOnly === 'true') {
    if (!pastLeaderUserIds.length) {
      return res.json({
        success: true,
        data: {
          users: [],
          pagination: {
            total: 0,
            limit: parseInt(limit, 10),
            skip: parseInt(skip, 10),
            hasMore: false,
          },
        },
      });
    }
  }

  // Build search query
  const searchQuery = { isActive: true };
  
  applyUserSearchFilter(searchQuery, q);
  
  if (role) {
    searchQuery.role = role;
  }
  
  const safeDepartment = asSafeString(department, 100);
  if (safeDepartment) {
    searchQuery.department = safeDepartment;
  }
  
  const safeSkills = (Array.isArray(skills) ? skills : typeof skills === 'string' ? [skills] : [])
    .map((s) => asSafeString(s, 60))
    .filter(Boolean);
  if (safeSkills.length > 0) {
    searchQuery.skills = { $in: safeSkills };
  }

  if (pastLeadersOnly === 'true') {
    searchQuery._id = { $in: pastLeaderUserIds };
  } else if (excludePastLeaders === 'true' && pastLeaderUserIds.length) {
    searchQuery._id = { $nin: pastLeaderUserIds };
  }

  const users = await User.find(searchQuery)
    .select('-passwordHash')
    .limit(parseInt(limit, 10))
    .skip(parseInt(skip, 10))
    .sort({ createdAt: -1 });

  const total = await User.countDocuments(searchQuery);

  // Log search operation
  logger.info(`User search performed by ${req.user.id}`, {
    query: q,
    filters: { role, department, skills, excludePastLeaders, pastLeadersOnly },
    results: users.length,
    total
  });

  res.json({
    success: true,
    data: {
      users,
      pagination: {
        total,
        limit: parseInt(limit, 10),
        skip: parseInt(skip, 10),
        hasMore: total > parseInt(skip, 10) + users.length
      }
    }
  });
}));

// @route   GET /api/users/profile
// @desc    Get current user profile
// @access  Private
router.get('/profile', asyncHandler(async (req, res) => {
  const user = await User.findById(req.user.id).select('-passwordHash');
  
  if (!user) {
    throw notFoundErrorHandler('User');
  }

  res.json({
    success: true,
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
        yearOfStudy: getAcademicYearStatus(user).yearOfStudy,
        isAlumni: getAcademicYearStatus(user).isAlumni,
        academicYearReviewRequired: getAcademicYearStatus(user).academicYearReviewRequired,
        academicStartYear: user.academicStartYear,
        ...(isLabMember(req.user)
          ? {
              phone: user.phone,
              emailVerified: user.emailVerified,
              lastLogin: user.lastLogin,
            }
          : {}),
        profileImageUrl: user.profileImageUrl,
        bio: user.bio,
        skills: user.skills,
        isActive: user.isActive,
        emailVerified: user.emailVerified,
        permissions: user.permissions,
        preferences: user.preferences,
        lastLogin: user.lastLogin,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt
      }
    }
  });
}));

// @route   GET /api/users/dashboard
// @desc    Get current user's dashboard
// @access  Private
router.get('/dashboard', asyncHandler(async (req, res) => {
  const dashboard = await buildUserDashboard(req.user.id);
  if (!dashboard) {
    throw notFoundErrorHandler('User');
  }
  res.json({ success: true, data: { dashboard } });
}));

// @route   GET /api/users/club-members
// @desc    Get all club members (team_member, mentor, researcher, admin, community - excluding students)
// @access  Private
router.get('/club-members', asyncHandler(async (req, res) => {
  const { q, department, skills, limit = 50, skip = 0 } = req.query;

  // Build search query to exclude students
  const searchQuery = { 
    isActive: true,
    role: { $in: ['team_member', 'mentor', 'researcher', 'admin', 'community'] }
  };
  
  applyUserSearchFilter(searchQuery, q);
  
  const safeDepartment = asSafeString(department, 100);
  if (safeDepartment) {
    searchQuery.department = safeDepartment;
  }
  
  const safeSkills = (Array.isArray(skills) ? skills : typeof skills === 'string' ? [skills] : [])
    .map((s) => asSafeString(s, 60))
    .filter(Boolean);
  if (safeSkills.length > 0) {
    searchQuery.skills = { $in: safeSkills };
  }

  // Execute search with club member roles only
  const users = await User.find(searchQuery)
    .select('-passwordHash')
    .limit(parseInt(limit))
    .skip(parseInt(skip))
    .sort({ role: 1, firstName: 1, lastName: 1 });

  const total = await User.countDocuments(searchQuery);

  // Log search operation
  logger.info(`Club members search performed by ${req.user.id}`, {
    query: q,
    filters: { department, skills },
    results: users.length,
    total
  });

  res.json({
    success: true,
    data: {
      clubMembers: users.map(user => ({
        id: user._id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        fullName: user.fullName,
        displayName: user.displayName,
        role: user.role,
        subroles: user.subroles || [],
        specialization: user.specialization,
        experienceYears: user.experienceYears,
        department: user.department,
        yearOfStudy: getAcademicYearStatus(user).yearOfStudy,
        isAlumni: getAcademicYearStatus(user).isAlumni,
        academicYearReviewRequired: getAcademicYearStatus(user).academicYearReviewRequired,
        academicStartYear: user.academicStartYear,
        ...(isLabMember(req.user)
          ? {
              phone: user.phone,
              emailVerified: user.emailVerified,
              lastLogin: user.lastLogin,
            }
          : {}),
        profileImageUrl: user.profileImageUrl,
        bio: user.bio,
        skills: user.skills || [],
        achievements: user.achievements || [],
        socialLinks: user.socialLinks || {},
        currentProjects: user.currentProjects || [],
        createdAt: user.createdAt,
        updatedAt: user.updatedAt
      })),
      pagination: {
        total,
        limit: parseInt(limit),
        skip: parseInt(skip),
        hasMore: total > parseInt(skip) + users.length
      }
    }
  });
}));

// @route   GET /api/users/statistics
// @desc    Get user statistics (admin only)
// @access  Private (Admin)
router.get('/statistics', requireAdmin, asyncHandler(async (req, res) => {
  const stats = await User.getStatistics();

  res.json({
    success: true,
    data: {
      statistics: stats
    }
  });
}));

// @route   GET /api/users/departments
// @desc    Get list of departments
// @access  Private
router.get('/departments', asyncHandler(async (req, res) => {
  const departments = await User.distinct('department', { isActive: true });

  res.json({
    success: true,
    data: {
      departments: departments.filter(dept => dept).sort()
    }
  });
}));

// @route   GET /api/users/roles
// @desc    Get list of roles
// @access  Private
router.get('/roles', asyncHandler(async (req, res) => {
  const roles = ['student', 'team_member', 'mentor', 'researcher', 'community', 'admin'];

  res.json({
    success: true,
    data: {
      roles
    }
  });
}));

// @route   GET /api/users/subroles
// @desc    Get list of available subroles (deprecated - use /api/subroles/active instead)
// @access  Private
router.get('/subroles', asyncHandler(async (req, res) => {
  const Subrole = require('../models/Subrole');
  const subroles = await Subrole.getActiveSubroles();

  const subroleNames = subroles.map(subrole => subrole.name);

  res.json({
    success: true,
    data: {
      subroles: subroleNames
    },
    message: 'This endpoint is deprecated. Use /api/subroles/active for detailed subrole information.'
  });
}));

// @route   GET /api/users/:id
// @desc    Get user by ID
// @access  Private
router.get('/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;

  // Users can only view their own profile unless they're admin
  if (!isSameId(id, req.user?.id) && req.user?.role !== 'admin') {
    throw authorizationErrorHandler('Access denied. You can only view your own profile');
  }

  const user = await User.findById(id).select('-passwordHash');
  
  if (!user) {
    throw notFoundErrorHandler('User');
  }

  // Check if user is active (admin can view inactive users)
  if (!user.isActive && req.user.role !== 'admin') {
    throw notFoundErrorHandler('User');
  }

  res.json({
    success: true,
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
        yearOfStudy: getAcademicYearStatus(user).yearOfStudy,
        academicStartYear: user.academicStartYear,
        ...(isLabMember(req.user)
          ? {
              phone: user.phone,
              emailVerified: user.emailVerified,
              lastLogin: user.lastLogin,
            }
          : {}),
        profileImageUrl: user.profileImageUrl,
        bio: user.bio,
        skills: user.skills,
        isActive: user.isActive,
        emailVerified: user.emailVerified,
        permissions: user.permissions,
        preferences: user.preferences,
        lastLogin: user.lastLogin,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt
      }
    }
  });
}));

// @route   PUT /api/users/profile
// @desc    Update current user profile
// @access  Private
router.put('/profile', updateProfileValidation, asyncHandler(async (req, res) => {
  // Check for validation errors
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    throw validationErrorHandler(errors);
  }

  const updateData = pickEditableProfileFields(req.body);

  const user = await User.findById(req.user.id);
  
  if (!user) {
    throw notFoundErrorHandler('User');
  }

  if (Number.isInteger(user.academicStartYear)) {
    delete updateData.academicStartYear;
    delete updateData.yearOfStudy;
  } else if (updateData.academicStartYear === undefined) {
    delete updateData.yearOfStudy;
  }

  // Check if student ID is being updated and if it's already taken
  if (updateData.studentId && updateData.studentId !== user.studentId) {
    const existingUser = await User.findOne({ studentId: updateData.studentId });
    if (existingUser) {
      throw conflictErrorHandler('Student ID is already taken');
    }
  }

  // Update user
  Object.assign(user, updateData);
  await user.save();

  // Log profile update
  logger.info(`User profile updated by ${req.user.id}`, {
    updatedFields: Object.keys(updateData)
  });

  res.json({
    success: true,
    message: 'Profile updated successfully',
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
        profileImageUrl: user.profileImageUrl,
        bio: user.bio,
        skills: user.skills,
        isActive: user.isActive,
        emailVerified: user.emailVerified,
        permissions: user.permissions,
        preferences: user.preferences,
        lastLogin: user.lastLogin,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt
      }
    }
  });
}));

// @route   PUT /api/users/:id
// @desc    Update user by ID (admin only)
// @access  Private (Admin)
router.put('/:id', requireAdmin, updateUserValidation, asyncHandler(async (req, res) => {
  // Check for validation errors
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    throw validationErrorHandler(errors);
  }

  const { id } = req.params;
  const updateData = { ...req.body };

  const user = await User.findById(id);
  
  if (!user) {
    throw notFoundErrorHandler('User');
  }

  // Check if student ID is being updated and if it's already taken
  if (updateData.studentId && updateData.studentId !== user.studentId) {
    const existingUser = await User.findOne({ studentId: updateData.studentId });
    if (existingUser) {
      throw conflictErrorHandler('Student ID is already taken');
    }
  }

  // Capture previous role before mutating user
  const previousRole = user.role;

  // Update user
  Object.assign(user, updateData);
  await user.save();

  // Log user update by admin
  logger.info(`User updated by admin ${req.user.id}`, {
    targetUserId: id,
    updatedFields: Object.keys(updateData)
  });

  // Notify user if role changed
  if (updateData.role && updateData.role !== previousRole) {
    try {
      await sendRoleAssignedEmail({ email: user.email, fullName: `${user.firstName} ${user.lastName}`, role: updateData.role });
    } catch (_) {
      /* best-effort role assigned email */
    }
  }

  res.json({
    success: true,
    message: 'User updated successfully',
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
        profileImageUrl: user.profileImageUrl,
        bio: user.bio,
        skills: user.skills,
        isActive: user.isActive,
        emailVerified: user.emailVerified,
        permissions: user.permissions,
        preferences: user.preferences,
        lastLogin: user.lastLogin,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt
      }
    }
  });
}));

// @route   DELETE /api/users/:id
// @desc    Delete user (admin only)
// @access  Private (Admin)
router.delete('/:id', requireAdmin, asyncHandler(async (req, res) => {
  const { id } = req.params;

  // Cannot delete self
  if (isSameId(id, req.user?.id)) {
    throw new Error('Cannot delete your own account');
  }

  const user = await User.findById(id);
  
  if (!user) {
    throw notFoundErrorHandler('User');
  }

  // Soft delete - mark as inactive instead of removing
  user.isActive = false;
  await user.save();
  await revokeAllUserSessions(id, 'account_deactivated');

  // Log user deactivation
  logger.info(`User deactivated by admin ${req.user.id}`, {
    targetUserId: id,
    targetUserEmail: user.email
  });

  res.json({
    success: true,
    message: 'User deactivated successfully'
  });
}));

// @route   POST /api/users/:id/reactivate
// @desc    Reactivate user (admin only)
// @access  Private (Admin)
router.post('/:id/reactivate', requireAdmin, asyncHandler(async (req, res) => {
  const { id } = req.params;

  const user = await User.findById(id);
  
  if (!user) {
    throw notFoundErrorHandler('User');
  }

  if (user.isActive) {
    throw new Error('User is already active');
  }

  // Reactivate user
  user.isActive = true;
  await user.save();

  // Log user reactivation
  logger.info(`User reactivated by admin ${req.user.id}`, {
    targetUserId: id,
    targetUserEmail: user.email
  });

  res.json({
    success: true,
    message: 'User reactivated successfully'
  });
}));

// @route   POST /api/users/:id/mark-past-leader
// @desc    Promote a leadership team member to past leader (admin only)
// @access  Private (Admin)
router.post('/:id/mark-past-leader', requireAdmin, [
  body('position').isString().trim().isLength({ min: 2, max: 100 }),
  tenureDateValidator('tenureStart'),
  tenureDateValidator('tenureEnd', { optional: true }),
  body('description').optional({ nullable: true }).isString().trim().isLength({ max: 1000 }),
  body('subrole').optional({ nullable: true }).isString().trim().isLength({ max: 100 }),
  body('removeFromLeadership').optional().isBoolean().toBoolean(),
  body('isActive').optional().isBoolean().toBoolean(),
], asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) throw validationErrorHandler(errors);

  const { id } = req.params;
  const {
    position,
    tenureStart,
    tenureEnd,
    description,
    subrole,
    removeFromLeadership = true,
    isActive = true,
  } = req.body;

  if (tenureEnd && compareTenureDates(tenureEnd, tenureStart) < 0) {
    return res.status(400).json({
      success: false,
      error: { message: 'tenureEnd cannot be before tenureStart' },
    });
  }

  const user = await User.findById(id);
  if (!user) throw notFoundErrorHandler('User');

  const fullName = `${user.firstName || ''} ${user.lastName || ''}`.trim() || user.email;

  const pastLeader = await PastLeader.create({
    userId: user._id,
    fullName,
    position,
    tenureStart,
    tenureEnd,
    imageUrl: user.profileImageUrl,
    linkedinUrl: user.socialLinks?.linkedin,
    email: user.email,
    description: description || user.bio,
    subrole,
    isActive,
    createdBy: req.user.id,
  });

  const previousSubroles = [...(user.subroles || [])];

  if (removeFromLeadership) {
    if (subrole) {
      user.subroles = (user.subroles || []).filter((s) => s !== subrole);
    } else {
      user.subroles = [];
    }
    await user.save();
  }

  logger.info(`User marked as past leader by admin ${req.user.id}`, {
    targetUserId: id,
    pastLeaderId: pastLeader._id,
    position,
    tenureStart,
    tenureEnd,
    subrole,
    removeFromLeadership,
  });

  res.status(201).json({
    success: true,
    message: 'Leadership member marked as past leader',
    data: {
      pastLeader: pastLeader.toObject(),
      user: {
        id: user._id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        subroles: user.subroles || [],
        previousSubroles,
      },
    },
  });
}));

// @route   PUT /api/users/:id/subroles
// @desc    Update user subroles (admin only)
// @access  Private (Admin)
router.put('/:id/subroles', requireAdmin, [
  body('subroles')
    .isArray()
    .withMessage('Subroles must be an array'),
  
  body('subroles.*')
    .custom(async (subroleName) => {
      const Subrole = require('../models/Subrole');
      const subrole = await Subrole.findOne({ name: subroleName, isActive: true });
      if (!subrole) {
        throw new Error('Invalid or inactive subrole');
      }
      return true;
    })
], asyncHandler(async (req, res) => {
  // Check for validation errors
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    throw validationErrorHandler(errors);
  }

  const { id } = req.params;
  const { subroles } = req.body;

  const user = await User.findById(id);
  
  if (!user) {
    throw notFoundErrorHandler('User');
  }

  // Capture previous subroles before mutating user
  const previousSubroles = Array.isArray(user.subroles) ? [...user.subroles] : [];

  // Update subroles
  user.subroles = subroles;
  await user.save();
  await revokeAllUserSessions(id, 'subroles_updated');

  // Log subrole update by admin (without sensitive PII)
  logger.info(`User subroles updated by admin ${req.user.id}`, {
    actorId: req.user.id,
    targetUserId: id,
    newSubroles: subroles,
    previousSubroles
  });

  res.json({
    success: true,
    message: 'User subroles updated successfully',
    data: {
      user: {
        id: user._id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
        subroles: user.subroles,
        department: user.department,
        updatedAt: user.updatedAt
      }
    }
  });
}));

module.exports = router;

// Dashboard helpers and routes

// Build a consolidated dashboard for a single userId
async function buildUserDashboard(userId) {
  let userQuery = User.findById(userId).select('-passwordHash');
  if (typeof userQuery?.lean === 'function') userQuery = userQuery.lean();
  const useMsgCount = typeof InternalMessage.countDocuments === 'function';

  const [
    user,
    leadOrMemberProjects,
    organizedEvents,
    registeredEvents,
    instructedWorkshops,
    registeredWorkshops,
    inboxMessages,
    inboxCountRaw,
    sentCount,
    newsApplications,
    projectRequestsSubmitted
  ] = await Promise.all([
    userQuery,
    Project.find({ $or: [{ teamLeaderId: userId }, { 'teamMembers.userId': userId }] })
      .select('title status startDate endDate teamLeaderId teamMembers achievements category progress')
      .lean(),
    Event.find({ organizerId: userId })
      .select('title type startDate endDate status')
      .lean(),
    Event.find({ 'registrations.userId': userId })
      .select({ title: 1, type: 1, startDate: 1, endDate: 1, status: 1, registrations: { $elemMatch: { userId } } })
      .lean(),
    Workshop.find({ instructorId: userId })
      .select('title startDate endDate status credits')
      .lean(),
    Workshop.find({ 'registrations.userId': userId })
      .select({ title: 1, startDate: 1, endDate: 1, status: 1, credits: 1, registrations: { $elemMatch: { userId } } })
      .lean(),
    InternalMessage.find({ recipientId: userId }).select('subject isRead createdAt').sort({ createdAt: -1 }).limit(10).lean(),
    useMsgCount ? InternalMessage.countDocuments({ recipientId: userId }) : Promise.resolve(null),
    useMsgCount ? InternalMessage.countDocuments({ senderId: userId }) : Promise.resolve(0),
    NewsApplication.find({ 'applicant.userId': userId }).select('type status submittedAt').lean(),
    ProjectRequest.find({ submittedBy: userId }).select('title status submittedAt').lean(),
  ]);
  const inboxCount = inboxCountRaw !== null ? inboxCountRaw : inboxMessages.length;

  if (!user) return null;

  // Derive counts and highlights
  const competitionsParticipated = (registeredEvents || []).filter(e => e.type === 'competition');
  const totalCompetitions = competitionsParticipated.length;
  const achievements = Array.isArray(user.achievements) ? user.achievements : [];

  // Reduce event/workshop registrations to the entry for this user for status if needed
  function pickRegistrationStatus(docArray) {
    return (docArray || []).map(d => {
      const reg = Array.isArray(d.registrations)
        ? d.registrations.find(r => String(r.userId) === String(userId))
        : null;
      return {
        id: d._id,
        title: d.title,
        type: d.type,
        startDate: d.startDate,
        endDate: d.endDate,
        status: d.status,
        registrationStatus: reg?.attendanceStatus || 'registered'
      };
    });
  }

  const dashboard = {
    user: {
      id: user._id,
      displayName: user.displayName,
      role: user.role,
      department: user.department,
      subroles: user.subroles || [],
      profileCompletion: user.profileCompletion,
      createdAt: user.createdAt,
    },
    achievements,
    projects: {
      total: leadOrMemberProjects.length,
      items: leadOrMemberProjects.map(p => ({
        id: p._id,
        title: p.title,
        status: p.status,
        category: p.category,
        progress: p.progress,
        startDate: p.startDate,
        endDate: p.endDate,
        teamLeaderId: p.teamLeaderId,
        teamSize: (p.teamMembers?.length || 0) + 1,
        achievements: p.achievements || [],
      }))
    },
    events: {
      organized: organizedEvents,
      registered: pickRegistrationStatus(registeredEvents)
    },
    workshops: {
      instructed: instructedWorkshops,
      registered: pickRegistrationStatus(registeredWorkshops)
    },
    competitions: {
      participatedCount: totalCompetitions
    },
    communications: {
      inboxCount,
      sentCount,
      recentInbox: inboxMessages.map(m => ({ id: m._id, subject: m.subject, isRead: m.isRead, createdAt: m.createdAt }))
    },
    applications: {
      newsApplications,
      projectRequests: projectRequestsSubmitted
    }
  };

  return dashboard;
}

// @route   GET /api/users/dashboard
// @desc    Get current user's dashboard
// @access  Private
router.get('/dashboard', asyncHandler(async (req, res) => {
  const dashboard = await buildUserDashboard(req.user.id);
  if (!dashboard) {
    throw notFoundErrorHandler('User');
  }
  res.json({ success: true, data: { dashboard } });
}));

// @route   GET /api/users/:id/dashboard
// @desc    Get a specific user's dashboard (self or admin)
// @access  Private
router.get('/:id/dashboard', asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!isSameId(id, req.user?.id) && req.user?.role !== 'admin') {
    throw authorizationErrorHandler('Access denied. You can only view your own dashboard');
  }
  const dashboard = await buildUserDashboard(id);
  if (!dashboard) {
    throw notFoundErrorHandler('User');
  }
  res.json({ success: true, data: { dashboard } });
}));

// @route   GET /api/users/dashboards
// @desc    Get dashboards summary for all users (admin only)
// @access  Private (Admin)
router.get('/dashboards/all', requireAdmin, asyncHandler(async (req, res) => {
  const users = await User.find({ isActive: true }).select('_id firstName lastName role department createdAt');
  const results = await Promise.all(users.map(async u => {
    const d = await buildUserDashboard(u._id);
    return {
      userId: u._id,
      name: `${u.firstName} ${u.lastName}`,
      role: u.role,
      department: u.department,
      createdAt: u.createdAt,
      stats: {
        projects: d?.projects?.total || 0,
        achievements: (d?.achievements || []).length,
        competitionsParticipated: d?.competitions?.participatedCount || 0,
        inboxMessages: d?.communications?.inboxCount || 0
      }
    };
  }));
  res.json({ success: true, data: { dashboards: results } });
}));
