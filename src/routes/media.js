const express = require('express');
const { body, param, query, validationResult } = require('express-validator');
const router = express.Router();
const { optionalAuth, verifyToken, requireAdminPageAccess, requireProjectLeaderOrOwner, isLabMember } = require('../middleware/auth');
const { uploadLimiter } = require('../utils/botProtection');
const Media = require('../models/Media');
const MediaCategory = require('../models/MediaCategory');
const MediaCollection = require('../models/MediaCollection');
const { asyncHandler, validationErrorHandler, notFoundErrorHandler, authorizationErrorHandler } = require('../middleware/errorHandler');
const { pickFields } = require('../utils/pickFields');
const { escapeRegex } = require('../utils/querySafety');

const MEDIA_MUTABLE_FIELDS = [
  'title',
  'description',
  'fileUrl',
  'thumbnailUrl',
  'fileType',
  'fileSize',
  'dimensions',
  'duration',
  'categoryId',
  'tags',
  'isFeatured',
  'labMembersOnly',
];

const applyLabMembersOnlyFilter = (filter, user) => {
  if (!isLabMember(user)) {
    filter.labMembersOnly = { $ne: true };
  }
  return filter;
};

const assertCanViewMedia = (item, user) => {
  if (item.labMembersOnly && !isLabMember(user)) {
    throw authorizationErrorHandler('This media is only available to signed-in lab members');
  }
};

// TODO: Implement media routes
// - GET /api/media - List media files
// - GET /api/media/:id - Get media file details
// - POST /api/media - Create media file
// - PUT /api/media/:id - Update media file
// - DELETE /api/media/:id - Delete media file
// - GET /api/media/categories - List media categories
// - POST /api/media/upload - Upload media file
// - GET /api/media/search - Search media files

// GET /api/media/categories - List media categories (must be before /:id route)
router.get('/categories', optionalAuth, asyncHandler(async (req, res) => {
  const items = await MediaCategory.find({}).sort({ name: 1 });
  res.json({ success: true, data: { items } });
}));

// GET /api/media/collections - List media collections (must be before /:id route)
router.get('/collections', optionalAuth, asyncHandler(async (req, res) => {
  const items = await MediaCollection.find({}).sort({ createdAt: -1 });
  res.json({ success: true, data: { items } });
}));

router.get(
  '/',
  optionalAuth,
  [
    query('fileType').optional().isIn(['image', 'video', 'document', 'audio']),
    query('categoryId').optional().isString(),
    query('q').optional().isString(),
    query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
    query('skip').optional().isInt({ min: 0 }).toInt(),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    const { fileType, categoryId, q, limit = 20, skip = 0 } = req.query;
    const filter = {};
    if (fileType) filter.fileType = fileType;
    if (categoryId) filter.categoryId = categoryId;
    if (q) {
      const safeQ = escapeRegex(q);
      if (safeQ) filter.title = { $regex: safeQ, $options: 'i' };
    }
    applyLabMembersOnlyFilter(filter, req.user);
    const [items, total] = await Promise.all([
      Media.find(filter).limit(limit).skip(skip).sort({ createdAt: -1 }),
      Media.countDocuments(filter),
    ]);
    res.json({ success: true, data: { items, pagination: { total, limit, skip, hasMore: total > skip + items.length } } });
  })
);

router.get('/upload-permission', verifyToken, requireProjectLeaderOrOwner, (req, res) => {
  res.set('Cache-Control', 'no-store').json({ success: true, data: { canUpload: true } });
});

// GET /api/media/:id - Get media file details (public)
router.get(
  '/:id',
  optionalAuth,
  [param('id').isString()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    
    const item = await Media.findById(req.params.id);
    if (!item) throw notFoundErrorHandler('Media');
    assertCanViewMedia(item, req.user);
    
    // Increment view count (best-effort, non-blocking)
    Media.findByIdAndUpdate(item._id, { $inc: { viewCount: 1 } }).catch(() => {});
    
    res.json({ success: true, data: { item } });
  })
);

// POST /api/media/:id/view - Increment view count (public)
router.post(
  '/:id/view',
  optionalAuth,
  [param('id').isString()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    
    const item = await Media.findById(req.params.id);
    if (!item) throw notFoundErrorHandler('Media');
    assertCanViewMedia(item, req.user);
    
    // Increment view count
    const updated = await Media.findByIdAndUpdate(
      item._id, 
      { $inc: { viewCount: 1 } }, 
      { new: true, select: 'viewCount' }
    );
    
    res.json({ 
      success: true, 
      message: 'View count updated', 
      data: { viewCount: updated.viewCount } 
    });
  })
);

router.post(
  '/',
  verifyToken,
  uploadLimiter,
  requireProjectLeaderOrOwner, // Allow project leaders to create media
  [
    body('title').isString().isLength({ min: 2, max: 255 }),
    body('fileUrl').isString(),
    body('fileType').isIn(['image', 'video', 'document', 'audio']),
    body('uploadedBy').isString(),
    body('labMembersOnly').optional().isBoolean().toBoolean(),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    // Ensure uploadedBy matches the authenticated user and only allowlisted fields are stored
    const mediaData = {
      ...pickFields(req.body, MEDIA_MUTABLE_FIELDS),
      uploadedBy: req.user.id,
    };
    const created = await Media.create(mediaData);
    res.status(201).json({ success: true, message: 'Media created', data: { item: created } });
  })
);

router.put(
  '/:id',
  verifyToken,
  requireProjectLeaderOrOwner,
  [
    param('id').isString(),
    body('title').optional().isString().isLength({ min: 2, max: 255 }),
    body('description').optional().isString().isLength({ max: 2000 }),
    body('fileUrl').optional().isString().isLength({ max: 500 }),
    body('thumbnailUrl').optional().isString().isLength({ max: 500 }),
    body('fileType').optional().isIn(['image', 'video', 'document', 'audio']),
    body('fileSize').optional().isFloat({ min: 0 }),
    body('dimensions').optional().isString().isLength({ max: 50 }),
    body('duration').optional().isFloat({ min: 0 }),
    body('categoryId').optional({ nullable: true }).isString(),
    body('tags').optional().isArray(),
    body('tags.*').optional().isString().isLength({ max: 100 }),
    body('isFeatured').optional().isBoolean().toBoolean(),
    body('labMembersOnly').optional().isBoolean().toBoolean(),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    const updateData = pickFields(req.body, MEDIA_MUTABLE_FIELDS);
    const updated = await Media.findByIdAndUpdate(req.params.id, updateData, { new: true, runValidators: true });
    if (!updated) throw notFoundErrorHandler('Media');
    res.json({ success: true, message: 'Media updated', data: { item: updated } });
  })
);

router.delete('/:id', verifyToken, requireProjectLeaderOrOwner, [param('id').isString()], asyncHandler(async (req, res) => {
  const deleted = await Media.findByIdAndDelete(req.params.id);
  if (!deleted) throw notFoundErrorHandler('Media');
  res.json({ success: true, message: 'Media deleted' });
}));

// Media categories CRUD operations
router.post('/categories', verifyToken, requireAdminPageAccess('media'), [body('name').isString().isLength({ min: 2, max: 100 })], asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) throw validationErrorHandler(errors);
  const created = await MediaCategory.create({ name: req.body.name, description: req.body.description, parentCategoryId: req.body.parentCategoryId });
  res.status(201).json({ success: true, message: 'Category created', data: { item: created } });
}));

router.put('/categories/:id', verifyToken, requireAdminPageAccess('media'), [param('id').isString()], asyncHandler(async (req, res) => {
  const updated = await MediaCategory.findByIdAndUpdate(req.params.id, req.body, { new: true });
  if (!updated) throw notFoundErrorHandler('MediaCategory');
  res.json({ success: true, message: 'Category updated', data: { item: updated } });
}));

router.delete('/categories/:id', verifyToken, requireAdminPageAccess('media'), [param('id').isString()], asyncHandler(async (req, res) => {
  const deleted = await MediaCategory.findByIdAndDelete(req.params.id);
  if (!deleted) throw notFoundErrorHandler('MediaCategory');
  res.json({ success: true, message: 'Category deleted' });
}));

// Media collections CRUD operations
router.post('/collections', verifyToken, requireAdminPageAccess('media'), [body('name').isString().isLength({ min: 2, max: 255 })], asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) throw validationErrorHandler(errors);
  const created = await MediaCollection.create({ name: req.body.name, description: req.body.description, coverMediaId: req.body.coverMediaId, isPublic: req.body.isPublic, createdBy: req.user.id, mediaItems: req.body.mediaItems || [] });
  res.status(201).json({ success: true, message: 'Collection created', data: { item: created } });
}));

module.exports = router;
