const jwt = require('jsonwebtoken');
const { getRedisClient } = require('../config/redis');
const User = require('../models/User');
const Subrole = require('../models/Subrole');
const logger = require('../utils/logger');
const { hasFullAdminAccess, hasAdminPagePermission } = require('../config/adminPermissions');
const { 
  authenticationErrorHandler, 
  authorizationErrorHandler,
  asyncHandler,
  notFoundErrorHandler,
} = require('./errorHandler');

const isRedisEnabled = () => process.env.REDIS_ENABLED === 'true';

// Verify JWT token
const verifyToken = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return next(authenticationErrorHandler('Access token required'));
    }

    const token = authHeader.substring(7); // Remove 'Bearer ' prefix

    // Check if token is blacklisted (only when Redis is enabled)
    if (isRedisEnabled()) {
      const redisClient = getRedisClient();
      const isBlacklisted = await redisClient.get(`blacklist:${token}`);
      if (isBlacklisted) {
        return next(authenticationErrorHandler('Token has been revoked'));
      }
    }

    // Verify token
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (decoded.type && decoded.type !== 'access') {
      return next(authenticationErrorHandler('Invalid token type'));
    }
    
    // Check if user still exists
    const user = await User.findById(decoded.sub).select('-passwordHash');
    
    if (!user) {
      return next(authenticationErrorHandler('User no longer exists'));
    }

    if (user.isActive === false) {
      return next(authenticationErrorHandler('User account is deactivated'));
    }

    // Merge subrole permissions with user permissions
    let allPermissions = [...(user.permissions || [])];
    if (user.subroles && user.subroles.length > 0) {
      try {
        const subroles = await Subrole.find({ 
          name: { $in: user.subroles },
          isActive: true 
        }).select('permissions');
        
        subroles.forEach(subrole => {
          if (subrole.permissions && Array.isArray(subrole.permissions)) {
            allPermissions = [...allPermissions, ...subrole.permissions];
          }
        });
        
        // Remove duplicates
        allPermissions = [...new Set(allPermissions)];
      } catch (error) {
        logger.error('Error fetching subrole permissions:', error);
        // Continue with user permissions only if subrole fetch fails
      }
    }

    // Add user info to request
    req.user = {
      id: user._id,
      email: user.email,
      role: user.role,
      firstName: user.firstName,
      lastName: user.lastName,
      permissions: allPermissions,
      subroles: user.subroles || [],
    };

    // Log successful authentication
    logger.logAuth('token_verification', user._id, true, {
      ip: req.ip,
      userAgent: req.get('User-Agent'),
    });

    next();
  } catch (error) {
    if (error.name === 'JsonWebTokenError') {
      return next(authenticationErrorHandler('Invalid token'));
    }
    if (error.name === 'TokenExpiredError') {
      return next(authenticationErrorHandler('Token expired'));
    }
    
    logger.error('Token verification error:', error);
    return next(authenticationErrorHandler('Token verification failed'));
  }
};

// Optional authentication (doesn't fail if no token)
const optionalAuth = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return next(); // Continue without authentication
    }

    const token = authHeader.substring(7);
    
    // Check if token is blacklisted (only when Redis is enabled)
    if (isRedisEnabled()) {
      const redisClient = getRedisClient();
      const isBlacklisted = await redisClient.get(`blacklist:${token}`);
      if (isBlacklisted) {
        return next(); // Continue without authentication
      }
    }

    // Verify token
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    if (decoded.type && decoded.type !== 'access') {
      return next();
    }
    
    // Check if user exists and is active
    const user = await User.findById(decoded.sub).select('-passwordHash');
    
    if (user && user.isActive) {
      req.user = {
        id: user._id,
        email: user.email,
        role: user.role,
        firstName: user.firstName,
        lastName: user.lastName,
        permissions: user.permissions || [],
        subroles: user.subroles || [],
      };
    }

    next();
  } catch (error) {
    // Continue without authentication on any error
    next();
  }
};

// Role-based access control
const requireRole = (...roles) => {
  return (req, res, next) => {
    if (!req.user) {
      return next(authenticationErrorHandler());
    }

    if (!roles.includes(req.user.role)) {
      return next(authorizationErrorHandler(
        `Access denied. Required roles: ${roles.join(', ')}`
      ));
    }

    next();
  };
};

// Permission-based access control
const requirePermission = (...permissions) => {
  return (req, res, next) => {
    if (!req.user) {
      return next(authenticationErrorHandler());
    }

    const userPermissions = req.user.permissions || [];
    const hasPermission = permissions.every(permission => 
      userPermissions.includes(permission)
    );

    if (!hasPermission) {
      return next(authorizationErrorHandler(
        `Access denied. Required permissions: ${permissions.join(', ')}`
      ));
    }

    next();
  };
};

// Admin only access - checks role==='admin', system:admin permission, or full-access subroles (lab_president, lab_vice_president)
const requireAdmin = (req, res, next) => {
  if (!req.user) {
    return next(authenticationErrorHandler());
  }

  if (!hasFullAdminAccess(req.user)) {
    return next(authorizationErrorHandler(
      'Access denied. Admin role or system:admin permission required.'
    ));
  }

  next();
};

const requireAdminPageAccess = (pageKey) => {
  const middleware = (req, _res, next) => {
    if (!req.user) {
      return next(authenticationErrorHandler());
    }
    if (!hasAdminPagePermission(req.user, pageKey)) {
      return next(authorizationErrorHandler(`Access denied for admin section: ${pageKey}`));
    }
    next();
  };
  middleware.pageKey = pageKey;
  return middleware;
};

// Mentor or higher access
const requireMentor = requireRole('mentor', 'researcher', 'admin');

// Team member or higher access (excludes students and community users)
const requireTeamMember = requireRole('team_member', 'mentor', 'researcher', 'admin');

// Student or higher access
const requireStudent = requireRole('student', 'team_member', 'mentor', 'researcher', 'admin');

// Resource ownership check
const requireOwnership = (model, resourceIdField = 'id') => {
  return asyncHandler(async (req, res, next) => {
    if (!req.user) {
      return next(authenticationErrorHandler());
    }

    const resourceId = req.params[resourceIdField];
    const resource = await model.findById(resourceId);

    if (!resource) {
      return next(notFoundErrorHandler('Resource'));
    }

    // Admin can access any resource
    if (req.user.role === 'admin') {
      req.resource = resource;
      return next();
    }

    // Check if user owns the resource
    const ownershipField = resource.userId ? 'userId' : 'createdBy';
    if (resource[ownershipField] && resource[ownershipField].toString() === req.user.id.toString()) {
      req.resource = resource;
      return next();
    }

    // Check if user is a team member (for projects)
    if (resource.teamMembers && Array.isArray(resource.teamMembers)) {
      const isTeamMember = resource.teamMembers.some(member => 
        member.userId.toString() === req.user.id.toString()
      );
      if (isTeamMember) {
        req.resource = resource;
        return next();
      }
    }

    return next(authorizationErrorHandler('Access denied. You do not own this resource'));
  });
};

// Project team member check
const requireProjectTeamMember = asyncHandler(async (req, res, next) => {
  if (!req.user) {
    return next(authenticationErrorHandler());
  }

  const projectId = req.params.id || req.params.projectId;
  const Project = require('../models/Project');
  const project = await Project.findById(projectId);

  if (!project) {
    return next(notFoundErrorHandler('Project'));
  }

  // Admin role or system:admin permission can access any project
  const userPermissions = req.user.permissions || [];
  if (req.user.role === 'admin' || userPermissions.includes('system:admin')) {
    req.project = project;
    return next();
  }

  // Check if user is team leader or mentor
  if (project.teamLeaderId?.toString() === req.user.id.toString() || 
      project.mentorId?.toString() === req.user.id.toString()) {
    req.project = project;
    return next();
  }

  // Check if user is a team member
  const isTeamMember = (project.teamMembers || []).some(member => 
    member.userId?.toString() === req.user.id.toString()
  );

  if (isTeamMember) {
    req.project = project;
    return next();
  }

  return next(authorizationErrorHandler('Access denied. You are not a member of this project'));
});

// Check if user is team member role AND project leader (for full project management)
const requireProjectLeaderAccess = asyncHandler(async (req, res, next) => {
  if (!req.user) {
    return next(authenticationErrorHandler());
  }

  const projectId = req.params.id || req.params.projectId;
  const Project = require('../models/Project');
  const project = await Project.findById(projectId);

  if (!project) {
    return next(notFoundErrorHandler('Project'));
  }

  // Admin can access any project
  if (req.user.role === 'admin') {
    req.project = project;
    req.isProjectLeader = true;
    return next();
  }

  // Check if user is team member role AND project leader
  const isTeamMemberRole = req.user.role === 'team_member';
  const isProjectLeader = project.teamLeaderId?.toString() === req.user.id.toString();
  
  if (isTeamMemberRole && isProjectLeader) {
    req.project = project;
    req.isProjectLeader = true;
    return next();
  }

  // Also allow mentors and researchers who are project leaders
  if ((req.user.role === 'mentor' || req.user.role === 'researcher') && isProjectLeader) {
    req.project = project;
    req.isProjectLeader = true;
    return next();
  }

  // If user is mentor of the project, allow access
  if (project.mentorId?.toString() === req.user.id.toString()) {
    req.project = project;
    req.isProjectLeader = false;
    return next();
  }

  return next(authorizationErrorHandler('Access denied. You must be a team member and project leader, or a mentor/admin to manage this project'));
});

// Check if user is a project leader or owner for media management
const requireProjectLeaderOrOwner = asyncHandler(async (req, res, next) => {
  if (!req.user) {
    return next(authenticationErrorHandler());
  }

  // Admin role or system:admin permission can access anything
  const userPermissions = req.user.permissions || [];
  if (req.user.role === 'admin' || userPermissions.includes('system:admin')) {
    return next();
  }

  // Mentor/Researcher can access
  if (['mentor', 'researcher'].includes(req.user.role)) {
    return next();
  }

  const Project = require('../models/Project');

  // For media operations on an existing item, check media uploader or the media's associated project
  if (req.params.id) {
    const Media = require('../models/Media');
    const media = await Media.findById(req.params.id);

    if (!media) {
      return next(notFoundErrorHandler('Media'));
    }

    if (media.uploadedBy?.toString() === req.user.id.toString()) {
      return next();
    }

    if (media.projectId) {
      const project = await Project.findById(media.projectId);
      if (project && (
        project.teamLeaderId?.toString() === req.user.id.toString() ||
        project.mentorId?.toString() === req.user.id.toString()
      )) {
        return next();
      }
    }

    return next(authorizationErrorHandler('Access denied. You must be the media owner, associated project leader, mentor, or admin to manage this media'));
  }

  // For media creation with a projectId, verify leadership/mentorship of that specific project
  if (req.body?.projectId) {
    const project = await Project.findById(req.body.projectId);
    if (project && (
      project.teamLeaderId?.toString() === req.user.id.toString() ||
      project.mentorId?.toString() === req.user.id.toString()
    )) {
      return next();
    }
    return next(authorizationErrorHandler('Access denied. You must be the project leader or mentor of the target project to manage its media'));
  }

  // For general upload permission / unattached media creation, check if user leads a project
  const isProjectLeader = await Project.findOne({
    teamLeaderId: req.user.id
  });

  if (isProjectLeader) {
    return next();
  }

  return next(authorizationErrorHandler('Access denied. You must be a project leader, media owner, mentor, or admin to manage media'));
});

// Workshop instructor check
const requireWorkshopInstructor = asyncHandler(async (req, res, next) => {
  if (!req.user) {
    return next(authenticationErrorHandler());
  }

  const workshopId = req.params.id || req.params.workshopId;
  const Workshop = require('../models/Workshop');
  const workshop = await Workshop.findById(workshopId);

  if (!workshop) {
    return next(notFoundErrorHandler('Workshop'));
  }

  // Admin can access any workshop
  if (req.user.role === 'admin') {
    req.workshop = workshop;
    return next();
  }

  // Check if user is the instructor
  if (workshop.instructorId.toString() === req.user.id.toString()) {
    req.workshop = workshop;
    return next();
  }

  return next(authorizationErrorHandler('Access denied. You are not the instructor of this workshop'));
});

// Rate limiting for authentication endpoints
const LAB_MEMBER_ROLES = ['team_member', 'mentor', 'researcher', 'admin'];

const isLabMember = (user) => {
  if (!user?.role) return false;
  return LAB_MEMBER_ROLES.includes(String(user.role).toLowerCase());
};

const authRateLimit = require('express-rate-limit')({
  windowMs: parseInt(process.env.AUTH_RATE_LIMIT_WINDOW_MS) || 15 * 60 * 1000, // 15 minutes
  max: parseInt(process.env.AUTH_RATE_LIMIT_MAX_REQUESTS) || 5, // limit each IP to 5 requests per windowMs
  message: {
    error: 'Too many authentication attempts, please try again later.',
    retryAfter: parseInt(process.env.AUTH_RATE_LIMIT_RETRY_AFTER) || 15,
  },
  standardHeaders: true,
  legacyHeaders: false,
  // Skip rate limiting if disabled via environment variable
  skip: (_req) =>
    process.env.DISABLE_AUTH_RATE_LIMIT === 'true' ||
    (process.env.NODE_ENV === 'test' && process.env.TEST_AUTH_RATE_LIMIT !== 'true'),
});

module.exports = {
  verifyToken,
  optionalAuth,
  requireRole,
  requirePermission,
  requireAdmin,
  requireAdminPageAccess,
  hasAdminPagePermission,
  requireMentor,
  requireTeamMember,
  requireStudent,
  requireOwnership,
  requireProjectTeamMember,
  requireProjectLeaderAccess,
  requireProjectLeaderOrOwner,
  requireWorkshopInstructor,
  authRateLimit,
  isLabMember,
  LAB_MEMBER_ROLES,
};
