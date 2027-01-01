const express = require('express');
const { body, param, query, validationResult } = require('express-validator');
const router = express.Router();
const { verifyToken, requireAdminPageAccess, hasAdminPagePermission } = require('../middleware/auth');
const { projectRequestLimiter, authenticatedReadLimiter, adminMutationLimiter } = require('../utils/botProtection');
const { enforceIdempotency } = require('../middleware/idempotency');

router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method === 'GET' || req.method === 'HEAD') {
    return authenticatedReadLimiter(req, res, next);
  }
  return adminMutationLimiter(req, res, next);
});

const {
  REQUEST_TYPES,
  WORKFLOW_STATUSES,
  getUserApprovalRoles,
  getActionableRolesForRequest,
  approveProjectRequestStage,
  rejectProjectRequestStage,
  notifyOnRequestSubmitted,
} = require('../services/projectApprovalService');

const requireProjectRequestApprover = (req, _res, next) => {
  if (!req.user) {
    return next(authorizationErrorHandler('Authentication required'));
  }
  if (
    getUserApprovalRoles(req.user).length > 0 ||
    hasAdminPagePermission(req.user, 'project_requests')
  ) {
    return next();
  }
  return next(authorizationErrorHandler('Access denied for project request approval'));
};
const ProjectRequest = require('../models/ProjectRequest');
const User = require('../models/User');
const { asyncHandler, validationErrorHandler, notFoundErrorHandler, authorizationErrorHandler } = require('../middleware/errorHandler');
const { uploadProjectDocument, validateProjectDocumentFile } = require('../utils/upload');
const { isSafeHttpUrl } = require('../utils/querySafety');
const { pickFields } = require('../utils/pickFields');

const PROJECT_REQUEST_WRITABLE_FIELDS = [
  'requestType',
  'title',
  'description',
  'teamSize',
  'estimatedDurationMonths',
  'category',
  'projectStatus',
  'priority',
  'difficulty',
  'startDate',
  'endDate',
  'budget',
  'budgetEstimate',
  'estimatedHours',
  'mentorId',
  'imageUrl',
  'videoUrl',
  'githubUrl',
  'documentationUrl',
  'achievements',
  'tags',
  'teamMembers',
  'projectRequirements',
  'expectedOutcomes',
  'equipmentNeeded',
  'safetyConsiderations',
];

const PROJECT_REQUEST_ADMIN_WRITABLE_FIELDS = [
  ...PROJECT_REQUEST_WRITABLE_FIELDS,
  'reviewNotes',
];

const projectRequestFieldValidators = [
  body('requestType').optional().isIn(REQUEST_TYPES).withMessage('Request type must be either project or startup'),
  body('title').optional().isString().isLength({ min: 5, max: 255 }),
  body('description').optional().isString().isLength({ min: 20, max: 5000 }),
  body('teamSize').optional().isInt({ min: 1, max: 20 }).toInt(),
  body('estimatedDurationMonths').optional().isInt({ min: 1, max: 24 }).toInt(),
  body('category').optional().isString().isLength({ max: 100 }).trim(),
  body('projectStatus').optional().isIn(['upcoming', 'ongoing', 'completed', 'on_hold']).bail().custom((status, { req }) => {
    if (status === 'completed' && !req.body.startDate) throw new Error('Start date is required for completed projects');
    return true;
  }),
  body('priority').optional().isIn(['low', 'medium', 'high', 'critical']),
  body('difficulty').optional().isIn(['beginner', 'intermediate', 'advanced', 'expert']),
  body('startDate').optional({ checkFalsy: true }).isISO8601().toDate(),
  body('endDate').optional({ checkFalsy: true }).isISO8601().toDate().bail().custom((endDate, { req }) => {
    if (req.body.startDate && endDate <= new Date(req.body.startDate)) throw new Error('End date must be after start date');
    return true;
  }),
  body('budget').optional({ checkFalsy: true }).isFloat({ min: 0 }).toFloat(),
  body('estimatedHours').optional({ checkFalsy: true }).isInt({ min: 1 }).toInt(),
  body('mentorId').optional({ checkFalsy: true }).isMongoId(),
  body('imageUrl').optional({ checkFalsy: true }).matches(/^https?:\/\/.+\.(jpg|jpeg|png|gif|webp)$/i).isLength({ max: 500 }),
  body('videoUrl').optional({ checkFalsy: true }).matches(/^https?:\/\/(www\.)?(youtube\.com|youtu\.be|vimeo\.com|dailymotion\.com)\/.+/i).isLength({ max: 500 }),
  body('githubUrl').optional({ checkFalsy: true }).matches(/^https?:\/\/(www\.)?github\.com\/.+/i).isLength({ max: 500 }),
  body('documentationUrl').optional({ checkFalsy: true }).isURL({ protocols: ['http', 'https'], require_protocol: true }).isLength({ max: 500 }),
  body('achievements').optional().isArray({ max: 50 }),
  body('achievements.*').optional().isString().isLength({ max: 500 }),
  body('tags').optional().isArray({ max: 50 }),
  body('tags.*').optional().isString().isLength({ max: 50 }),
  body('teamMembers').optional().isArray({ max: 20 }).bail().custom(async (members, { req }) => {
    const memberIds = members.map(member => member?.userId);
    if (memberIds.some(id => typeof id !== 'string' || !/^[a-f\d]{24}$/i.test(id))) {
      throw new Error('Each team member must have a valid user ID');
    }
    if (new Set(memberIds).size !== memberIds.length) {
      throw new Error('Team members cannot contain duplicate users');
    }
    if (memberIds.some(id => id === req.user.id.toString())) {
      throw new Error('The requester is automatically assigned as team leader');
    }
    const eligibleRoles = ['team_member', 'mentor', 'researcher', 'admin', 'community'];
    const users = await Promise.all(memberIds.map(id => User.findById(id)));
    if (users.some(user => !user || !user.isActive || !eligibleRoles.includes(user.role))) {
      throw new Error('Team members must be active registered club members');
    }
    return true;
  }),
  body('teamMembers.*.userId').isMongoId(),
  body('teamMembers.*.proposedRole').isString().isLength({ min: 1, max: 100 }),
  body('teamMembers.*.availabilityHoursPerWeek').optional({ checkFalsy: true }).isInt({ min: 1, max: 40 }).toInt(),
  body('teamMembers.*.skills').optional().isArray({ max: 20 }),
  body('teamMembers.*.skills.*').optional().isString().isLength({ max: 100 }),
  body('teamMembers.*.responsibilities').optional().isArray({ max: 20 }),
  body('teamMembers.*.responsibilities.*').optional().isString().isLength({ max: 200 }),
  body('teamMembers.*.contribution').optional().isString().isLength({ max: 1000 }),
];
const projectRequestCreateValidators = [
  ...projectRequestFieldValidators,
  body('requestType')
    .exists()
    .withMessage('Request type (project or startup) is required')
    .bail()
    .isIn(REQUEST_TYPES)
    .withMessage('Request type must be either project or startup'),
  body('title').exists().withMessage('Title is required').bail().isString().isLength({ min: 5, max: 255 }),
  body('description').exists().withMessage('Description is required').bail().isString().isLength({ min: 20, max: 5000 }),
  body('teamSize').exists().withMessage('Team size is required').bail().isInt({ min: 1, max: 20 }).toInt(),
  body('estimatedDurationMonths').exists().withMessage('Estimated duration is required').bail().isInt({ min: 1, max: 24 }).toInt(),
];

// Project requests routes - allows any authenticated user to submit project ideas
// - GET /api/project-requests - List project requests
// - GET /api/project-requests/:id - Get project request details
// - GET /api/project-requests/my-requests - Get current user's project requests
// - POST /api/project-requests - Create project request (any authenticated user)
// - PUT /api/project-requests/:id - Update project request (owner or mentor+)
// - DELETE /api/project-requests/:id - Delete project request (owner or admin)
// - POST /api/project-requests/:id/approve - Approve project request (mentors only)
// - POST /api/project-requests/:id/reject - Reject project request (mentors only)
// - GET /api/project-requests/:id/audit-trail - Get audit trail for specific request (owner or admin)
// - GET /api/project-requests/audit-trails/all - Get all audit trails (admin only)
// - GET /api/project-requests/deleted - Get all deleted project requests (admin only)

const hasMentorOrAdminAccess = (user) => {
  if (!user) return false;
  const userPermissions = user.permissions || [];
  return (
    ['mentor', 'researcher', 'admin'].includes(user.role) ||
    userPermissions.includes('system:admin') ||
    hasAdminPagePermission(user, 'project_requests') ||
    getUserApprovalRoles(user).length > 0
  );
};

const getRefId = (ref) => (ref && typeof ref === 'object' && ref._id ? ref._id : ref);

const isProjectRequestOwner = (item, user) => {
  if (!item || !user) return false;
  const submittedById = getRefId(item.submittedBy);
  return Boolean(submittedById && String(submittedById) === String(user.id));
};

router.get(
  '/',
  verifyToken,
  [
    query('status')
      .optional()
      .isIn([
        'pending_project_manager',
        'pending_finance_and_inventory',
        'pending_presidential_approval',
        'approved',
        'rejected',
        'pending',
        'under_review',
        'on_hold',
      ]),
    query('requestType').optional().isIn(REQUEST_TYPES),
    query('stage').optional().isIn(['1', '2', '3']),
    query('pendingMyApproval').optional().isIn(['true', 'false']),
    query('search').optional().isString().trim().isLength({ max: 200 }),
    query('mentorId').optional().isString(),
    query('submittedBy').optional().isString(),
    query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
    query('skip').optional().isInt({ min: 0 }).toInt(),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    const { status, requestType, stage, pendingMyApproval, search, mentorId, submittedBy, limit = 20, skip = 0 } = req.query;
    const isMentorOrHigher = hasMentorOrAdminAccess(req.user);

    if (!isMentorOrHigher && submittedBy && String(submittedBy) !== String(req.user.id)) {
      throw authorizationErrorHandler('Access denied. You can only view your own project requests or need mentor+ privileges');
    }

    const baseScope = { isDeleted: { $ne: true } }; // Exclude soft-deleted records
    if (isMentorOrHigher) {
      if (submittedBy) baseScope.submittedBy = submittedBy;
    } else {
      baseScope.submittedBy = req.user.id;
    }

    const filter = { ...baseScope };
    if (status) filter.status = status;
    if (requestType) filter.requestType = requestType;
    if (stage) filter.currentStage = Number(stage);
    if (mentorId) filter.mentorId = mentorId;
    if (search) {
      const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      filter.$or = [{ title: regex }, { description: regex }];
    }

    const computeStats = async () => {
      const [
        totalCount,
        pendingProjectManager,
        pendingFinanceAndInventory,
        pendingPresidentialApproval,
        approved,
        rejected,
      ] = await Promise.all([
        ProjectRequest.countDocuments(baseScope),
        ProjectRequest.countDocuments({ ...baseScope, status: { $in: ['pending_project_manager', 'pending', 'under_review'] } }),
        ProjectRequest.countDocuments({ ...baseScope, status: 'pending_finance_and_inventory' }),
        ProjectRequest.countDocuments({ ...baseScope, status: 'pending_presidential_approval' }),
        ProjectRequest.countDocuments({ ...baseScope, status: 'approved' }),
        ProjectRequest.countDocuments({ ...baseScope, status: 'rejected' }),
      ]);
      return {
        total: totalCount,
        pendingProjectManager,
        pendingFinanceAndInventory,
        pendingPresidentialApproval,
        approved,
        rejected,
      };
    };

    if (pendingMyApproval === 'true') {
      const [allCandidates, stats] = await Promise.all([
        ProjectRequest.find(filter)
          .populate('submittedBy', 'firstName lastName email role')
          .populate('mentorId', 'firstName lastName email role')
          .populate('teamLeaderId', 'firstName lastName email role')
          .sort({ submittedAt: -1 }),
        computeStats(),
      ]);
      const actionable = allCandidates.filter(
        (item) => getActionableRolesForRequest(item, req.user).length > 0
      );
      const paged = actionable.slice(skip, skip + limit);
      return res.json({
        success: true,
        data: {
          items: paged,
          stats,
          pagination: {
            total: actionable.length,
            limit,
            skip,
            hasMore: actionable.length > skip + paged.length,
          },
        },
      });
    }

    const [items, total, stats] = await Promise.all([
      ProjectRequest.find(filter)
        .populate('submittedBy', 'firstName lastName email role')
        .populate('mentorId', 'firstName lastName email role')
        .populate('teamLeaderId', 'firstName lastName email role')
        .limit(limit)
        .skip(skip)
        .sort({ submittedAt: -1 }),
      ProjectRequest.countDocuments(filter),
      computeStats(),
    ]);
    res.json({ success: true, data: { items, stats, pagination: { total, limit, skip, hasMore: total > skip + items.length } } });
  })
);

// @route   GET /api/project-requests/my-requests
// @desc    Get current user's project requests
// @access  Private
router.get('/my-requests', verifyToken, [
  query('status').optional().isIn([
    'pending_project_manager',
    'pending_finance_and_inventory',
    'pending_presidential_approval',
    'approved',
    'rejected',
    'pending',
    'under_review',
    'on_hold',
  ]),
  query('requestType').optional().isIn(REQUEST_TYPES),
  query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
  query('skip').optional().isInt({ min: 0 }).toInt(),
], asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) throw validationErrorHandler(errors);
  
  const { status, requestType, limit = 20, skip = 0 } = req.query;
  const filter = { submittedBy: req.user.id, isDeleted: { $ne: true } }; // Exclude soft-deleted records
  
  if (status) filter.status = status;
  if (requestType) filter.requestType = requestType;
  
  const [items, total] = await Promise.all([
    ProjectRequest.find(filter)
      .populate('mentorId', 'firstName lastName email role')
      .populate('teamLeaderId', 'firstName lastName email role')
      .populate('teamMembers.userId', 'firstName lastName email role')
      .limit(limit)
      .skip(skip)
      .sort({ submittedAt: -1 }),
    ProjectRequest.countDocuments(filter),
  ]);
  
  res.json({ 
    success: true, 
    data: { 
      items, 
      pagination: { 
        total, 
        limit, 
        skip, 
        hasMore: total > skip + items.length 
      } 
    } 
  });
}));

// @route   GET /api/project-requests/deleted
// @desc    Get all deleted project requests (admin only)
// @access  Private (Admin)
router.get('/deleted', verifyToken, requireAdminPageAccess('project_requests'), [
  query('status').optional().isIn(['pending', 'under_review', 'approved', 'rejected', 'on_hold']),
  query('submittedBy').optional().isString(),
  query('deletedBy').optional().isString(),
  query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
  query('skip').optional().isInt({ min: 0 }).toInt(),
  query('sortBy').optional().isIn(['deletedAt', 'submittedAt', 'title']),
  query('sortOrder').optional().isIn(['asc', 'desc']),
], asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) throw validationErrorHandler(errors);
  
  const { 
    status, 
    submittedBy, 
    deletedBy, 
    limit = 20, 
    skip = 0, 
    sortBy = 'deletedAt', 
    sortOrder = 'desc' 
  } = req.query;
  
  // Build filter for deleted projects
  const filter = { isDeleted: true };
  
  if (status) filter.status = status;
  if (submittedBy) filter.submittedBy = submittedBy;
  if (deletedBy) filter.deletedBy = deletedBy;
  
  // Build sort object
  const sort = {};
  sort[sortBy] = sortOrder === 'asc' ? 1 : -1;
  
  const [items, total] = await Promise.all([
    ProjectRequest.find(filter)
      .populate('submittedBy', 'firstName lastName email role')
      .populate('deletedBy', 'firstName lastName email role')
      .populate('mentorId', 'firstName lastName email role')
      .populate('teamMembers.userId', 'firstName lastName email role')
      .limit(parseInt(limit))
      .skip(parseInt(skip))
      .sort(sort),
    ProjectRequest.countDocuments(filter),
  ]);
  
  res.json({ 
    success: true, 
    data: { 
      items, 
      pagination: { 
        total, 
        limit: parseInt(limit), 
        skip: parseInt(skip), 
        hasMore: total > parseInt(skip) + items.length 
      } 
    } 
  });
}));

router.get('/:id', verifyToken, [param('id').isMongoId().withMessage('Invalid project request ID')], asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) throw validationErrorHandler(errors);
  const item = await ProjectRequest.findOne({ _id: req.params.id, isDeleted: { $ne: true } })
    .populate('submittedBy', 'firstName lastName email role')
    .populate('mentorId', 'firstName lastName email role')
    .populate('teamLeaderId', 'firstName lastName email role')
    .populate('teamMembers.userId', 'firstName lastName email role');
  if (!item || item.isDeleted) throw notFoundErrorHandler('ProjectRequest');

  if (!isProjectRequestOwner(item, req.user) && !hasMentorOrAdminAccess(req.user)) {
    throw authorizationErrorHandler('Access denied. You can only view your own project requests or need mentor+ privileges');
  }

  res.json({ success: true, data: { item } });
}));

// @route   GET /api/project-requests/:id/document
// @desc    Download project request document
// @access  Private (Owner, Mentor, or Admin)
router.get('/:id/document', verifyToken, [param('id').isMongoId().withMessage('Invalid project request ID')], asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) throw validationErrorHandler(errors);
  const projectRequest = await ProjectRequest.findById(req.params.id);
  if (!projectRequest) throw notFoundErrorHandler('ProjectRequest');
  
  // Check if document exists (support both local files and Cloudinary URLs)
  if (!projectRequest.document || (!projectRequest.document.path && !projectRequest.document.url && !projectRequest.document.secureUrl && !projectRequest.document.documentUrl)) {
    return res.status(404).json({
      success: false,
      message: 'Document not found for this project request'
    });
  }
  
  // Check if user is the owner, mentor+, or admin
  const isOwner = projectRequest.submittedBy.toString() === req.user.id.toString();
  const isAdmin = req.user.role === 'admin';
  const isMentorOrHigher = ['mentor', 'researcher', 'admin'].includes(req.user.role);
  
  // Admin can always view documents (including approved projects)
  if (isAdmin) {
    // Admin has full access - proceed
  } else {
    // For non-admin users, check basic permissions
    if (!isOwner && !isMentorOrHigher) {
      throw authorizationErrorHandler('Access denied. You can only view documents for your own project requests or need mentor+ privileges');
    }
    
    // For approved projects, additional restrictions for non-admin
    if (projectRequest.status === 'approved' && !isOwner) {
      // Allow mentors to view documents of approved projects
      if (!isMentorOrHigher) {
        throw authorizationErrorHandler('Access denied. Only administrators, owners, or mentors can view documents of approved projects.');
      }
    }
  }
  
  // Handle Cloudinary URL documents - redirect only to safe HTTP(S) URLs
  if (projectRequest.document.secureUrl || projectRequest.document.url || projectRequest.document.documentUrl) {
    const documentUrl = projectRequest.document.secureUrl || projectRequest.document.url || projectRequest.document.documentUrl;
    if (!isSafeHttpUrl(documentUrl)) {
      return res.status(400).json({ success: false, message: 'Invalid document URL scheme' });
    }
    return res.redirect(302, documentUrl);
  }
  
  // Handle local file documents
  if (projectRequest.document.path) {
    const path = require('path');
    const fs = require('fs');
    const filePath = path.join(__dirname, '../../', projectRequest.document.path);
    
    // Check if file exists on disk
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({
        success: false,
        message: 'Document file not found on server'
      });
    }
    
    // Send the file
    res.download(filePath, projectRequest.document.originalName || projectRequest.document.documentName || projectRequest.document.filename, (err) => {
      if (err) {
        if (!res.headersSent) {
          res.status(500).json({
            success: false,
            message: 'Error downloading file'
          });
        }
      }
    });
  } else {
    return res.status(404).json({
      success: false,
      message: 'Document path or URL not found'
    });
  }
}));

router.post(
  '/',
  verifyToken,
  projectRequestLimiter,
  (req, res, next) => {
    // Handle multer errors before validation
    uploadProjectDocument(req, res, (err) => {
      if (err) {
        const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
        return res.status(status).json({
          success: false,
          message: err.message || 'File upload error',
          error: err.code === 'LIMIT_FILE_SIZE' ? 'File too large. Maximum size is 10MB.' : err.message
        });
      }
      if (req.file) {
        const check = validateProjectDocumentFile(req.file);
        if (!check.valid) {
          return res.status(check.status || 415).json({
            success: false,
            code: check.code,
            message: check.message,
          });
        }
      }
      next();
    });
  },
  enforceIdempotency({ scope: 'project-request:create' }),
  projectRequestCreateValidators,
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    
    const payload = {
      ...req.body,
      requestType: req.body.requestType,
      teamLeaderId: req.user.id,
      submittedBy: req.user.id,
      submittedAt: new Date(),
      status: WORKFLOW_STATUSES.STAGE_1,
      currentStage: 1,
      approvals: {
        projectManager: { status: 'pending' },
        financeManager: { status: 'pending' },
        inventoryManager: { status: 'pending' },
        labPresident: { status: 'pending' },
        labVicePresident: { status: 'pending' },
      },
    };
    for (const internalField of [
      'isPublic',
      'isFeatured',
      'projectId',
      'sourceProjectRequestId',
      'reviewedBy',
      'reviewedAt',
      'reviewNotes',
      'approvalDate',
      'rejectionReason',
      'rejection',
      'approvalHistory',
      'isDeleted',
      'auditTrail',
    ]) {
      delete payload[internalField];
    }
    
    // Handle document - supports both Cloudinary (JSON) and local file upload
    if (req.file) {
      // File upload via multipart/form-data
      const path = require('path');
      
      // Handle memory storage (Vercel/serverless) vs disk storage
      if (req.file.buffer) {
        // Memory storage (Vercel) - file is in buffer
        // Note: On Vercel, files should be uploaded to Cloudinary by frontend
        // This is a fallback for direct file uploads
        payload.document = {
          filename: req.file.originalname,
          originalName: req.file.originalname,
          documentName: req.file.originalname,
          mimetype: req.file.mimetype,
          size: req.file.size,
          bytes: req.file.size,
          documentSize: req.file.size,
          format: path.extname(req.file.originalname).replace('.', ''),
          documentFormat: path.extname(req.file.originalname).replace('.', ''),
          uploadedAt: new Date(),
          // Note: On Vercel, file should be uploaded to Cloudinary by frontend
          // This buffer-based upload is not recommended for production
        };
      } else if (req.file.path) {
        // Disk storage (local development)
        const relativePath = path.relative(path.join(__dirname, '../../'), req.file.path);
        payload.document = {
          filename: req.file.filename,
          originalName: req.file.originalname,
          documentName: req.file.originalname,
          path: relativePath,
          mimetype: req.file.mimetype,
          size: req.file.size,
          bytes: req.file.size,
          documentSize: req.file.size,
          format: path.extname(req.file.originalname).replace('.', ''),
          documentFormat: path.extname(req.file.originalname).replace('.', ''),
          uploadedAt: new Date()
        };
      }
    } else if (req.body.document) {
      // Cloudinary document data from JSON body
      const docData = typeof req.body.document === 'string' ? JSON.parse(req.body.document) : req.body.document;
      payload.document = {
        secureUrl: docData.secureUrl || docData.url,
        url: docData.url || docData.secureUrl,
        publicId: docData.publicId || docData.public_id,
        public_id: docData.public_id || docData.publicId,
        format: docData.format || docData.documentFormat,
        documentFormat: docData.documentFormat || docData.format,
        bytes: docData.bytes || docData.size || docData.documentSize,
        size: docData.size || docData.bytes || docData.documentSize,
        documentSize: docData.documentSize || docData.bytes || docData.size,
        originalName: docData.originalName || docData.documentName,
        documentName: docData.documentName || docData.originalName,
        filename: docData.filename || docData.originalName || docData.documentName,
        mimetype: docData.mimetype || `application/${docData.format || docData.documentFormat}`,
        path: docData.path || docData.url || docData.secureUrl,
        documentUrl: docData.documentUrl || docData.url || docData.secureUrl,
        uploadedAt: docData.uploadedAt ? new Date(docData.uploadedAt) : new Date()
      };
    } else if (req.body.documentUrl) {
      // Support legacy format with separate document fields
      payload.document = {
        secureUrl: req.body.documentUrl,
        url: req.body.documentUrl,
        documentUrl: req.body.documentUrl,
        originalName: req.body.documentName || 'document',
        documentName: req.body.documentName || 'document',
        filename: req.body.documentName || 'document',
        size: req.body.documentSize || 0,
        bytes: req.body.documentSize || 0,
        documentSize: req.body.documentSize || 0,
        format: req.body.documentFormat || 'pdf',
        documentFormat: req.body.documentFormat || 'pdf',
        mimetype: `application/${req.body.documentFormat || 'pdf'}`,
        path: req.body.documentUrl,
        uploadedAt: new Date()
      };
      // Remove separate document fields from payload to avoid duplication
      delete payload.documentUrl;
      delete payload.documentName;
      delete payload.documentSize;
      delete payload.documentFormat;
    }
    
    if (Array.isArray(req.body.bomItems) && req.body.bomItems.length > 0) {
      const Equipment = require('../models/Equipment');
      const eqIds = req.body.bomItems.map((b) => b.equipmentId).filter(Boolean);
      const eqDocs = await Equipment.find({ _id: { $in: eqIds } }).select('name currentQuantity');
      const eqMap = new Map(eqDocs.map((d) => [String(d._id), d]));
      payload.bomItems = req.body.bomItems
        .filter((b) => eqMap.has(String(b.equipmentId)) && Number(b.quantity) >= 1)
        .map((b) => {
          const eq = eqMap.get(String(b.equipmentId));
          const qty = Math.floor(Number(b.quantity));
          const available = Number(eq.currentQuantity || 0);
          return {
            equipmentId: eq._id,
            itemName: eq.name,
            quantity: qty,
            availableQuantitySnapshot: available,
            needsProcurement: qty > available,
            notes: typeof b.notes === 'string' ? b.notes.trim().slice(0, 500) : '',
          };
        });
    }

    const created = await ProjectRequest.create(payload);
    
    // Add audit trail entry for creation
    created.addAuditEntry('created', req.user.id, {
      field: 'project_request',
      oldValue: null,
      newValue: 'Project request created'
    }, 'Initial project request submission', req);
    await created.save();
    await notifyOnRequestSubmitted(created);
    
    res.status(201).json({ success: true, message: 'Project request created', data: { item: created } });
  })
);

// @route   PUT /api/project-requests/:id
// @desc    Update project request (owner or mentor+)
// @access  Private (Owner or Mentor+)
router.put('/:id', verifyToken, [param('id').isMongoId().withMessage('Invalid project request ID')], 
  (req, res, next) => {
    // Handle optional file upload
    uploadProjectDocument(req, res, (err) => {
      if (err) {
        const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
        return res.status(status).json({
          success: false,
          message: err.message || 'File upload error',
          error: err.code === 'LIMIT_FILE_SIZE' ? 'File too large. Maximum size is 10MB.' : err.message
        });
      }
      if (req.file) {
        const check = validateProjectDocumentFile(req.file);
        if (!check.valid) {
          return res.status(check.status || 415).json({
            success: false,
            code: check.code,
            message: check.message,
          });
        }
      }
      next();
    });
  },
  projectRequestFieldValidators,
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    const projectRequest = await ProjectRequest.findById(req.params.id);
    if (!projectRequest) throw notFoundErrorHandler('ProjectRequest');
    
    // Check user roles
    const isOwner = projectRequest.submittedBy.toString() === req.user.id.toString();
    const isAdmin = req.user.role === 'admin';
    const isMentorOrHigher = ['mentor', 'researcher', 'admin'].includes(req.user.role);
    
    // CRITICAL: If project is approved, ONLY admin can make updates
    if (projectRequest.status === 'approved' && !isAdmin) {
      throw authorizationErrorHandler('Cannot update approved project requests. Only administrators can modify approved projects.');
    }
    
    // Admin can always update (including status changes on approved projects)
    if (isAdmin) {
      // Admin has full access - proceed with update
    } else {
      // For non-admin users, check basic permissions
      if (!isOwner && !isMentorOrHigher) {
        throw authorizationErrorHandler('Access denied. You can only update your own project requests or need mentor+ privileges');
      }
      
      // If user is owner (but not admin), restrict updates based on status
      if (isOwner && !isMentorOrHigher) {
        if (projectRequest.status === 'rejected') {
          throw authorizationErrorHandler('Cannot update rejected project requests. Please create a new request.');
        }
      }
    }
    
    // Track changes for audit trail
    const changes = [];
    for (const protectedField of ['status', 'currentStage', 'approvals', 'rejection', 'approvalHistory', 'projectId']) {
      if (req.body[protectedField] !== undefined) {
        throw authorizationErrorHandler(
          `Direct modification of "${protectedField}" is forbidden. Use the multi-stage approval endpoints.`
        );
      }
    }
    const allowedFields = isAdmin
      ? PROJECT_REQUEST_ADMIN_WRITABLE_FIELDS
      : PROJECT_REQUEST_WRITABLE_FIELDS;
    const updateData = pickFields(req.body, allowedFields);
    updateData.teamLeaderId = projectRequest.submittedBy;
    
    // Handle document update - supports both Cloudinary (JSON) and local file upload
    if (req.file) {
      // File upload via multipart/form-data
      const fs = require('fs');
      const path = require('path');
      
      // Handle memory storage (Vercel/serverless) vs disk storage
      if (req.file.buffer) {
        // Memory storage (Vercel) - file is in buffer
        // Note: On Vercel, files should be uploaded to Cloudinary by frontend
        
        // Delete old document file if it exists (only for local files)
        if (projectRequest.document && projectRequest.document.path && !projectRequest.document.url) {
          try {
            const oldFilePath = path.join(__dirname, '../../', projectRequest.document.path);
            if (fs.existsSync(oldFilePath)) {
              fs.unlinkSync(oldFilePath);
            }
          } catch (error) {
            // Ignore errors when deleting old files (e.g., on Vercel)
          }
        }
        
        updateData.document = {
          filename: req.file.originalname,
          originalName: req.file.originalname,
          documentName: req.file.originalname,
          mimetype: req.file.mimetype,
          size: req.file.size,
          bytes: req.file.size,
          documentSize: req.file.size,
          format: path.extname(req.file.originalname).replace('.', ''),
          documentFormat: path.extname(req.file.originalname).replace('.', ''),
          uploadedAt: new Date(),
          // Note: On Vercel, file should be uploaded to Cloudinary by frontend
        };
      } else if (req.file.path) {
        // Disk storage (local development)
        // Delete old document file if it exists (only for local files)
        if (projectRequest.document && projectRequest.document.path && !projectRequest.document.url) {
          try {
            const oldFilePath = path.join(__dirname, '../../', projectRequest.document.path);
            if (fs.existsSync(oldFilePath)) {
              fs.unlinkSync(oldFilePath);
            }
          } catch (error) {
            // Ignore errors when deleting old files
          }
        }
        
        // Store relative path from project root for easier access
        const relativePath = path.relative(path.join(__dirname, '../../'), req.file.path);
        updateData.document = {
          filename: req.file.filename,
          originalName: req.file.originalname,
          documentName: req.file.originalname,
          path: relativePath,
          mimetype: req.file.mimetype,
          size: req.file.size,
          bytes: req.file.size,
          documentSize: req.file.size,
          format: path.extname(req.file.originalname).replace('.', ''),
          documentFormat: path.extname(req.file.originalname).replace('.', ''),
          uploadedAt: new Date()
        };
      }
    } else if (req.body.document) {
      // Cloudinary document data from JSON body
      const docData = typeof req.body.document === 'string' ? JSON.parse(req.body.document) : req.body.document;
      updateData.document = {
        secureUrl: docData.secureUrl || docData.url,
        url: docData.url || docData.secureUrl,
        publicId: docData.publicId || docData.public_id,
        public_id: docData.public_id || docData.publicId,
        format: docData.format || docData.documentFormat,
        documentFormat: docData.documentFormat || docData.format,
        bytes: docData.bytes || docData.size || docData.documentSize,
        size: docData.size || docData.bytes || docData.documentSize,
        documentSize: docData.documentSize || docData.bytes || docData.size,
        originalName: docData.originalName || docData.documentName,
        documentName: docData.documentName || docData.originalName,
        filename: docData.filename || docData.originalName || docData.documentName,
        mimetype: docData.mimetype || `application/${docData.format || docData.documentFormat}`,
        path: docData.path || docData.url || docData.secureUrl,
        documentUrl: docData.documentUrl || docData.url || docData.secureUrl,
        uploadedAt: docData.uploadedAt ? new Date(docData.uploadedAt) : new Date()
      };
    } else if (req.body.documentUrl) {
      // Support legacy format with separate document fields
      updateData.document = {
        secureUrl: req.body.documentUrl,
        url: req.body.documentUrl,
        documentUrl: req.body.documentUrl,
        originalName: req.body.documentName || 'document',
        documentName: req.body.documentName || 'document',
        filename: req.body.documentName || 'document',
        size: req.body.documentSize || 0,
        bytes: req.body.documentSize || 0,
        documentSize: req.body.documentSize || 0,
        format: req.body.documentFormat || 'pdf',
        documentFormat: req.body.documentFormat || 'pdf',
        mimetype: `application/${req.body.documentFormat || 'pdf'}`,
        path: req.body.documentUrl,
        uploadedAt: new Date()
      };
      // Remove separate document fields from updateData to avoid duplication
      delete updateData.documentUrl;
      delete updateData.documentName;
      delete updateData.documentSize;
      delete updateData.documentFormat;
    }
    
    // Special handling for status updates: Admin can always update status, even on approved projects
    const isStatusUpdate = updateData.status !== undefined && updateData.status !== projectRequest.status;

    if (updateData.status === 'approved' && projectRequest.status !== 'approved') {
      return res.status(400).json({ success: false, message: 'Use the approval endpoint to approve a project request.' });
    }
    if (isStatusUpdate && !isMentorOrHigher) {
      throw authorizationErrorHandler('Only mentors and administrators can change project request status.');
    }
    
    // If updating status on an approved project, only admin can do this
    if (isStatusUpdate && projectRequest.status === 'approved' && !isAdmin) {
      throw authorizationErrorHandler('Cannot change status of approved project requests. Only administrators can modify the status of approved projects.');
    }
    
    // Compare each field and track changes
    Object.keys(updateData).forEach(key => {
      if (updateData[key] !== undefined && JSON.stringify(projectRequest[key]) !== JSON.stringify(updateData[key])) {
        changes.push({
          field: key,
          oldValue: projectRequest[key],
          newValue: updateData[key]
        });
      }
    });
    
    // Update the project request
    Object.assign(projectRequest, updateData);
    
    // Add audit trail entries for each change
    if (changes.length > 0) {
      changes.forEach(change => {
        projectRequest.addAuditEntry('updated', req.user.id, change, 
          `Updated ${change.field}`, req);
      });
    }
    
    await projectRequest.save();
    
    res.json({ success: true, message: 'Project request updated', data: { item: projectRequest } });
  })
);

router.post(
  '/:id/approve',
  verifyToken,
  requireProjectRequestApprover,
  [
    param('id').isMongoId().withMessage('Invalid project request ID'),
    body('role').optional().isString().trim(),
    body('reason').optional().isString().trim().isLength({ max: 1000 }),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const outcome = await approveProjectRequestStage({
      requestId: req.params.id,
      user: req.user,
      requestedRole: req.body?.role,
      reason: req.body?.reason,
      req,
    });

    res.json({
      success: true,
      message: outcome.isFinalApproval
        ? 'All approvals complete — request approved and published'
        : `${outcome.roleLabel} approved Stage ${outcome.stage}`,
      data: {
        request: outcome.request,
        project: outcome.project,
        stage: outcome.stage,
        nextStatus: outcome.nextStatus,
        isFinalApproval: outcome.isFinalApproval,
      },
    });
  })
);

router.post(
  '/:id/reject',
  verifyToken,
  requireProjectRequestApprover,
  [
    param('id').isMongoId().withMessage('Invalid project request ID'),
    body('role').optional().isString().trim(),
    body('reason')
      .exists()
      .withMessage('Rejection reason is required')
      .bail()
      .isString()
      .trim()
      .isLength({ min: 3, max: 1000 })
      .withMessage('Rejection reason must be between 3 and 1000 characters'),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const outcome = await rejectProjectRequestStage({
      requestId: req.params.id,
      user: req.user,
      requestedRole: req.body?.role,
      reason: req.body?.reason,
      req,
    });

    res.json({
      success: true,
      message: `Request rejected at Stage ${outcome.stage} by ${outcome.roleLabel}`,
      data: {
        request: outcome.request,
        stage: outcome.stage,
      },
    });
  })
);

// @route   DELETE /api/project-requests/:id
// @desc    Delete project request (owner or admin)
// @access  Private (Owner or Admin)
router.delete('/:id', verifyToken, [param('id').isMongoId().withMessage('Invalid project request ID')], asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) throw validationErrorHandler(errors);
  const projectRequest = await ProjectRequest.findById(req.params.id);
  if (!projectRequest) throw notFoundErrorHandler('ProjectRequest');
  
  // Check if user is the owner or admin
  const isOwner = projectRequest.submittedBy.toString() === req.user.id.toString();
  const isAdmin = req.user.role === 'admin';
  
  if (!isOwner && !isAdmin) {
    throw authorizationErrorHandler('Access denied. You can only delete your own project requests or need admin privileges');
  }
  
  // If user is owner, restrict deletion based on status
  if (isOwner && !isAdmin) {
    if (projectRequest.status === 'approved') {
      throw authorizationErrorHandler('Cannot delete approved project requests. Contact admin if needed.');
    }
    if (projectRequest.status === 'under_review') {
      throw authorizationErrorHandler('Cannot delete project requests under review. Contact mentor to withdraw.');
    }
  }
  
  // Add audit trail entry for deletion
  projectRequest.addAuditEntry('deleted', req.user.id, {
    field: 'project_request',
    oldValue: projectRequest.title,
    newValue: null
  }, req.body.reason || 'Project request deleted', req);
  
  await projectRequest.save();
  
  // Soft delete - mark as deleted instead of removing
  projectRequest.isDeleted = true;
  projectRequest.deletedAt = new Date();
  projectRequest.deletedBy = req.user.id;
  await projectRequest.save();
  
  res.json({ success: true, message: 'Project request deleted' });
}));

// @route   GET /api/project-requests/:id/audit-trail
// @desc    Get audit trail for a specific project request
// @access  Private (Owner or Admin)
router.get('/:id/audit-trail', verifyToken, [param('id').isMongoId().withMessage('Invalid project request ID')], asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) throw validationErrorHandler(errors);
  const projectRequest = await ProjectRequest.findById(req.params.id)
    .populate('auditTrail.performedBy', 'firstName lastName email role');
  
  if (!projectRequest) throw notFoundErrorHandler('ProjectRequest');
  
  // Check if user is the owner or admin
  const isOwner = projectRequest.submittedBy.toString() === req.user.id.toString();
  const isAdmin = req.user.role === 'admin';
  
  if (!isOwner && !isAdmin) {
    throw authorizationErrorHandler('Access denied. You can only view audit trail for your own project requests or need admin privileges');
  }
  
  const auditTrail = projectRequest.getAuditTrail();
  
  res.json({ 
    success: true, 
    data: { 
      projectRequestId: req.params.id,
      projectTitle: projectRequest.title,
      auditTrail 
    } 
  });
}));

// @route   GET /api/project-requests/audit-trails/all
// @desc    Get all audit trails (admin only)
// @access  Private (Admin)
router.get('/audit-trails/all', verifyToken, requireAdminPageAccess('project_requests'), [
  query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
  query('skip').optional().isInt({ min: 0 }).toInt(),
], asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) throw validationErrorHandler(errors);
  
  const { limit = 50, skip = 0 } = req.query;
  
  const projectRequests = await ProjectRequest.getAllAuditTrails(parseInt(limit), parseInt(skip));
  
  res.json({ 
    success: true, 
    data: { 
      projectRequests,
      pagination: {
        limit: parseInt(limit),
        skip: parseInt(skip)
      }
    } 
  });
}));

module.exports = router;
