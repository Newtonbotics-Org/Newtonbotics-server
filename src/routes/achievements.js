const express = require('express');
const sanitizeHtml = require('sanitize-html');
const { body, param, validationResult } = require('express-validator');
const mongoose = require('mongoose');
const { verifyToken } = require('../middleware/auth');
const Achievement = require('../models/Achievement');
const Project = require('../models/Project');
const User = require('../models/User');
const { asyncHandler, validationErrorHandler, notFoundErrorHandler } = require('../middleware/errorHandler');

const router = express.Router();

const ACHIEVEMENT_ALLOWED_SUBROLES = new Set([
  'lab_president',
  'lab_vice_president',
  'social_media_manager',
]);

function normalizeSubrole(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
}

function canManageAchievements(user) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.role !== 'team_member' || !Array.isArray(user.subroles)) return false;
  return user.subroles.some((subrole) => ACHIEVEMENT_ALLOWED_SUBROLES.has(normalizeSubrole(subrole)));
}

const requireAchievementManager = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ success: false, message: 'Authentication required' });
  }
  if (!canManageAchievements(req.user)) {
    return res.status(403).json({
      success: false,
      message: 'Access denied. Requires Admin, President, Vice-President, or Social Media Manager role.',
    });
  }
  next();
};

const achievementManagersOnly = [verifyToken, requireAchievementManager];
const fields = [
  body('competitionName').optional({ nullable: true, checkFalsy: true }).isString().trim().isLength({ min: 2, max: 200 }),
  body('award').optional({ nullable: true, checkFalsy: true }).isString().trim().isLength({ min: 1, max: 200 }),
  body('date').optional({ nullable: true, checkFalsy: true }).isISO8601().toDate(),
  body('organizer').optional({ nullable: true }).isString().trim().isLength({ max: 200 }),
  body('location').optional({ nullable: true }).isString().trim().isLength({ max: 200 }),
  body('description').optional({ nullable: true }).isString().isLength({ max: 5000 }),
  body('projectId').optional({ nullable: true, checkFalsy: true }).isMongoId(),
  body('teamMembers').optional().isArray({ max: 100 }),
  body('teamMembers.*').optional().isMongoId(),
  body('images').optional().isArray({ max: 10 }),
  body('images.*').optional().isURL({ protocols: ['http', 'https'], require_protocol: true }).isLength({ max: 1000 }),
  body('proofUrl').optional({ nullable: true, checkFalsy: true }).isURL({ protocols: ['http', 'https'], require_protocol: true }).isLength({ max: 1000 }),
  body('isPublished').optional().isBoolean().toBoolean(),
];
const editableFields = ['competitionName', 'award', 'date', 'organizer', 'location', 'description', 'projectId', 'teamMembers', 'images', 'proofUrl', 'isPublished'];

function validated(req) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) throw validationErrorHandler(errors);
}

function pickFields(body, includePublication = true) {
  const data = {};
  editableFields.forEach((field) => {
    if ((!includePublication && field === 'isPublished') || !Object.prototype.hasOwnProperty.call(body, field)) return;
    data[field] = body[field];
  });
  if (Object.prototype.hasOwnProperty.call(data, 'competitionName')) {
    data.competitionName = typeof data.competitionName === 'string' ? data.competitionName.trim() : '';
  }
  if (Object.prototype.hasOwnProperty.call(data, 'award')) {
    data.award = typeof data.award === 'string' ? data.award.trim() : '';
  }
  if (Object.prototype.hasOwnProperty.call(data, 'date')) {
    data.date = data.date || null;
  }
  if (Object.prototype.hasOwnProperty.call(data, 'organizer')) {
    data.organizer = typeof data.organizer === 'string' ? data.organizer.trim() : '';
  }
  if (Object.prototype.hasOwnProperty.call(data, 'location')) {
    data.location = typeof data.location === 'string' ? data.location.trim() : '';
  }
  if (Object.prototype.hasOwnProperty.call(data, 'projectId')) {
    const trimmedProjectId = typeof data.projectId === 'string' ? data.projectId.trim() : data.projectId;
    data.projectId = trimmedProjectId || null;
  }
  if (Object.prototype.hasOwnProperty.call(data, 'proofUrl')) {
    data.proofUrl = typeof data.proofUrl === 'string' ? data.proofUrl.trim() : '';
  }
  if (typeof data.description === 'string') {
    data.description = sanitizeHtml(data.description, { allowedTags: [], allowedAttributes: {} }).trim();
  }
  return data;
}

function hasMeaningfulAchievementData(data) {
  return Boolean(
    data.competitionName ||
    data.award ||
    data.date ||
    data.organizer ||
    data.location ||
    data.description ||
    data.projectId ||
    data.proofUrl ||
    (Array.isArray(data.teamMembers) && data.teamMembers.length > 0) ||
    (Array.isArray(data.images) && data.images.length > 0)
  );
}

async function validateReferences(data, existingItem = null) {
  if (data.projectId && !(await Project.exists({ _id: data.projectId }))) {
    const error = new Error('Project not found');
    error.statusCode = 400;
    throw error;
  }
  if (data.teamMembers?.length) {
    const uniqueMemberIds = Array.from(new Set(data.teamMembers.map(String)));
    const existingMemberSet = new Set(
      (existingItem?.teamMembers || []).map((memberId) => String(memberId._id || memberId))
    );
    const keptMemberIds = uniqueMemberIds.filter((id) => existingMemberSet.has(id));
    const addedMemberIds = uniqueMemberIds.filter((id) => !existingMemberSet.has(id));

    if (keptMemberIds.length) {
      const keptCount = await User.countDocuments({ _id: { $in: keptMemberIds } });
      if (keptCount !== keptMemberIds.length) {
        const error = new Error('One or more existing team members were not found');
        error.statusCode = 400;
        throw error;
      }
    }

    if (addedMemberIds.length) {
      const addedCount = await User.countDocuments({ _id: { $in: addedMemberIds }, isActive: true });
      if (addedCount !== addedMemberIds.length) {
        const error = new Error('One or more active team members were not found');
        error.statusCode = 400;
        throw error;
      }
    }
  }
}

router.get('/', asyncHandler(async (_req, res) => {
  const items = await Achievement.find({ isPublished: true })
    .populate('projectId', 'title')
    .populate('teamMembers', 'firstName lastName')
    .sort({ date: -1, createdAt: -1 });
  res.json({ success: true, data: { items } });
}));

router.get('/admin', ...achievementManagersOnly, asyncHandler(async (_req, res) => {
  const items = await Achievement.find({})
    .populate('projectId', 'title')
    .populate('teamMembers', 'firstName lastName')
    .sort({ date: -1, createdAt: -1 });
  res.json({ success: true, data: { items } });
}));

router.post('/', ...achievementManagersOnly, fields, asyncHandler(async (req, res) => {
  validated(req);
  const data = pickFields(req.body, true);
  if (!hasMeaningfulAchievementData(data)) {
    return res.status(400).json({ success: false, message: 'Please provide at least one achievement detail before submitting' });
  }
  await validateReferences(data);
  const isPublished = Object.prototype.hasOwnProperty.call(data, 'isPublished') ? Boolean(data.isPublished) : true;
  const created = await Achievement.create({ ...data, isPublished });
  const item = await Achievement.findById(created._id)
    .populate('projectId', 'title')
    .populate('teamMembers', 'firstName lastName');
  res.status(201).json({ success: true, data: { item: item || created } });
}));

router.put('/:id', ...achievementManagersOnly, [param('id').isMongoId(), ...fields], asyncHandler(async (req, res) => {
  validated(req);
  const data = pickFields(req.body);
  if (!Object.keys(data).length) {
    return res.status(400).json({ success: false, message: 'No editable fields provided' });
  }
  const existing = await Achievement.findById(req.params.id);
  if (!existing) throw notFoundErrorHandler('Achievement');
  await validateReferences(data, existing);
  const item = await Achievement.findByIdAndUpdate(req.params.id, data, { new: true, runValidators: true, strict: 'throw' })
    .populate('projectId', 'title')
    .populate('teamMembers', 'firstName lastName');
  if (!item) throw notFoundErrorHandler('Achievement');
  res.json({ success: true, data: { item } });
}));

router.delete('/:id', ...achievementManagersOnly, [param('id').isMongoId()], asyncHandler(async (req, res) => {
  validated(req);
  if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid achievement ID' });
  const item = await Achievement.findByIdAndDelete(req.params.id);
  if (!item) throw notFoundErrorHandler('Achievement');
  res.json({ success: true, message: 'Achievement deleted' });
}));

router.get('/:id', [param('id').isMongoId()], asyncHandler(async (req, res) => {
  validated(req);
  const item = await Achievement.findOne({ _id: req.params.id, isPublished: true })
    .populate('projectId', 'title')
    .populate('teamMembers', 'firstName lastName');
  if (!item) throw notFoundErrorHandler('Achievement');
  res.json({ success: true, data: { item } });
}));

module.exports = router;