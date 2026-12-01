const express = require('express');
const sanitizeHtml = require('sanitize-html');
const { body, param, validationResult } = require('express-validator');
const mongoose = require('mongoose');
const { verifyToken, requireAdmin } = require('../middleware/auth');
const Achievement = require('../models/Achievement');
const Project = require('../models/Project');
const User = require('../models/User');
const { asyncHandler, validationErrorHandler, notFoundErrorHandler } = require('../middleware/errorHandler');

const router = express.Router();
const adminOnly = [verifyToken, requireAdmin];
const fields = [
  body('competitionName').optional().isString().trim().isLength({ min: 2, max: 200 }),
  body('award').optional().isString().trim().isLength({ min: 1, max: 200 }),
  body('date').optional().isISO8601().toDate(),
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
  if (typeof data.description === 'string') {
    data.description = sanitizeHtml(data.description, { allowedTags: [], allowedAttributes: {} });
  }
  return data;
}

async function validateReferences(data) {
  if (data.projectId && !(await Project.exists({ _id: data.projectId }))) {
    const error = new Error('Project not found');
    error.statusCode = 400;
    throw error;
  }
  if (data.teamMembers?.length) {
    const count = await User.countDocuments({ _id: { $in: data.teamMembers }, isActive: true });
    if (count !== new Set(data.teamMembers.map(String)).size) {
      const error = new Error('One or more active team members were not found');
      error.statusCode = 400;
      throw error;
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

router.get('/admin', ...adminOnly, asyncHandler(async (_req, res) => {
  const items = await Achievement.find({})
    .populate('projectId', 'title')
    .populate('teamMembers', 'firstName lastName')
    .sort({ date: -1, createdAt: -1 });
  res.json({ success: true, data: { items } });
}));

router.post('/', ...adminOnly, fields, asyncHandler(async (req, res) => {
  validated(req);
  const data = pickFields(req.body, false);
  if (!data.competitionName || !data.award || !data.date) {
    return res.status(400).json({ success: false, message: 'Competition, award, and date are required' });
  }
  await validateReferences(data);
  const item = await Achievement.create({ ...data, isPublished: false });
  res.status(201).json({ success: true, data: { item } });
}));

router.put('/:id', ...adminOnly, [param('id').isMongoId(), ...fields], asyncHandler(async (req, res) => {
  validated(req);
  if (!Object.keys(pickFields(req.body)).length) {
    return res.status(400).json({ success: false, message: 'No editable fields provided' });
  }
  const data = pickFields(req.body);
  await validateReferences(data);
  const item = await Achievement.findByIdAndUpdate(req.params.id, data, { new: true, runValidators: true, strict: 'throw' })
    .populate('projectId', 'title')
    .populate('teamMembers', 'firstName lastName');
  if (!item) throw notFoundErrorHandler('Achievement');
  res.json({ success: true, data: { item } });
}));

router.delete('/:id', ...adminOnly, [param('id').isMongoId()], asyncHandler(async (req, res) => {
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