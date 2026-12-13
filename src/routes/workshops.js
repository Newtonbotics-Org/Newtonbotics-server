const express = require('express');
const { body, param, query, validationResult } = require('express-validator');
const router = express.Router();
const { optionalAuth, verifyToken, requireMentor, requireWorkshopInstructor, requireStudent } = require('../middleware/auth');
const { sendWorkshopRegistrationEmail } = require('../services/emailService');
const Workshop = require('../models/Workshop');
const {
  asyncHandler,
  validationErrorHandler,
  notFoundErrorHandler,
  conflictErrorHandler,
} = require('../middleware/errorHandler');
const { pickFields } = require('../utils/pickFields');

const WORKSHOP_MUTABLE_FIELDS = [
  'title',
  'description',
  'instructorId',
  'category',
  'level',
  'maxParticipants',
  'startDate',
  'endDate',
  'location',
  'onlineUrl',
  'materialsUrl',
  'videoRecordingUrl',
  'status',
  'credits',
];

const VALID_STATUS_TRANSITIONS = {
  upcoming: new Set(['upcoming', 'ongoing', 'completed', 'cancelled']),
  ongoing: new Set(['ongoing', 'completed', 'cancelled']),
  completed: new Set(['completed']),
  cancelled: new Set(['cancelled', 'upcoming']),
};

function isPositiveCapacity(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 1 || value > 10000) {
      throw new Error('maxParticipants must be a positive integer between 1 and 10000');
    }
    return true;
  }
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 10000) {
      return true;
    }
  }
  throw new Error('maxParticipants must be a positive integer between 1 and 10000');
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function findDuplicateWorkshop({ title, startDate, instructorId, excludeId }) {
  if (!title || !startDate || !instructorId || typeof Workshop.findOne !== 'function') {
    return null;
  }
  const normalizedTitle = String(title).trim();
  const filter = {
    title: { $regex: `^${escapeRegex(normalizedTitle)}$`, $options: 'i' },
    startDate: new Date(startDate),
    instructorId,
    status: { $ne: 'cancelled' },
  };
  if (excludeId) {
    filter._id = { $ne: excludeId };
  }
  return Workshop.findOne(filter);
}

// TODO: Implement workshop routes
// - GET /api/workshops - List workshops
// - GET /api/workshops/:id - Get workshop details
// - POST /api/workshops - Create workshop
// - PUT /api/workshops/:id - Update workshop
// - DELETE /api/workshops/:id - Delete workshop
// - POST /api/workshops/:id/register - Register for workshop
// - DELETE /api/workshops/:id/register - Unregister from workshop
// - GET /api/workshops/:id/participants - Get workshop participants

router.get(
  '/',
  optionalAuth,
  [
    query('status').optional().isIn(['upcoming', 'ongoing', 'completed', 'cancelled']),
    query('category').optional().isString(),
    query('level').optional().isIn(['beginner', 'intermediate', 'advanced']),
    query('q').optional().isString(),
    query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
    query('skip').optional().isInt({ min: 0 }).toInt(),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    const { status, category, level, q, limit = 20, skip = 0 } = req.query;
    const filter = {};
    if (status) filter.status = status;
    if (category) filter.category = category;
    if (level) filter.level = level;
    if (q) {
      const safeQ = escapeRegex(q);
      if (safeQ) filter.title = { $regex: safeQ, $options: 'i' };
    }
    const [items, total] = await Promise.all([
      Workshop.find(filter).limit(limit).skip(skip).sort({ startDate: 1 }),
      Workshop.countDocuments(filter),
    ]);
    res.json({ success: true, data: { items, pagination: { total, limit, skip, hasMore: total > skip + items.length } } });
  })
);

router.get('/:id', [param('id').isMongoId().withMessage('Invalid workshop ID')], asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) throw validationErrorHandler(errors);
  const item = await Workshop.findById(req.params.id);
  if (!item) throw notFoundErrorHandler('Workshop');
  res.json({ success: true, data: { item } });
}));

router.post(
  '/',
  verifyToken,
  requireMentor,
  [
    body('title').isString().trim().isLength({ min: 5, max: 255 }),
    body('description').isString().trim().isLength({ min: 20, max: 5000 }),
    body('instructorId').isMongoId().withMessage('Invalid instructor ID'),
    body('category').optional().isString().trim().isLength({ max: 100 }),
    body('level').isIn(['beginner', 'intermediate', 'advanced']),
    body('maxParticipants').custom(isPositiveCapacity).toInt(),
    body('startDate').isISO8601(),
    body('endDate').isISO8601(),
    body('location').optional().isString().trim().isLength({ max: 255 }),
    body('onlineUrl').optional().isString().trim().isLength({ max: 500 }),
    body('materialsUrl').optional().isString().trim().isLength({ max: 500 }),
    body('videoRecordingUrl').optional().isString().trim().isLength({ max: 500 }),
    body('status').optional().isIn(['upcoming', 'ongoing', 'completed', 'cancelled']),
    body('credits').optional().isFloat({ min: 0 }).toFloat(),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const workshopData = pickFields(req.body, WORKSHOP_MUTABLE_FIELDS);
    const start = new Date(workshopData.startDate);
    const end = new Date(workshopData.endDate);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
      throw validationErrorHandler({ array: () => [{ msg: 'endDate must be after startDate' }] });
    }

    const duplicate = await findDuplicateWorkshop({
      title: workshopData.title,
      startDate: start,
      instructorId: workshopData.instructorId,
    });
    if (duplicate) {
      throw conflictErrorHandler('A workshop with the same title, instructor, and start date already exists');
    }

    try {
      const created = await Workshop.create(workshopData);
      res.status(201).json({ success: true, message: 'Workshop created', data: { item: created } });
    } catch (err) {
      if (err && err.code === 11000) {
        throw conflictErrorHandler('A workshop with the same title, instructor, and start date already exists');
      }
      throw err;
    }
  })
);

router.put(
  '/:id',
  verifyToken,
  requireWorkshopInstructor,
  [
    param('id').isMongoId().withMessage('Invalid workshop ID'),
    body('title').optional().isString().trim().isLength({ min: 5, max: 255 }),
    body('description').optional().isString().trim().isLength({ min: 20, max: 5000 }),
    body('instructorId').optional().isMongoId().withMessage('Invalid instructor ID'),
    body('category').optional().isString().trim().isLength({ max: 100 }),
    body('level').optional().isIn(['beginner', 'intermediate', 'advanced']),
    body('maxParticipants').optional().custom(isPositiveCapacity).toInt(),
    body('startDate').optional().isISO8601(),
    body('endDate').optional().isISO8601(),
    body('location').optional().isString().trim().isLength({ max: 255 }),
    body('onlineUrl').optional().isString().trim().isLength({ max: 500 }),
    body('materialsUrl').optional().isString().trim().isLength({ max: 500 }),
    body('videoRecordingUrl').optional().isString().trim().isLength({ max: 500 }),
    body('status').optional().isIn(['upcoming', 'ongoing', 'completed', 'cancelled']),
    body('credits').optional().isFloat({ min: 0 }).toFloat(),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const existing = typeof Workshop.findById === 'function'
      ? await Workshop.findById(req.params.id)
      : null;
    if (typeof Workshop.findById === 'function' && !existing) throw notFoundErrorHandler('Workshop');

    const updateData = pickFields(req.body, WORKSHOP_MUTABLE_FIELDS);

    const nextStart = updateData.startDate
      ? new Date(updateData.startDate)
      : existing?.startDate ? new Date(existing.startDate) : null;
    const nextEnd = updateData.endDate
      ? new Date(updateData.endDate)
      : existing?.endDate ? new Date(existing.endDate) : null;
    if (nextStart && nextEnd && (Number.isNaN(nextStart.getTime()) || Number.isNaN(nextEnd.getTime()) || nextEnd <= nextStart)) {
      throw validationErrorHandler({ array: () => [{ msg: 'endDate must be after startDate' }] });
    }

    if (existing && updateData.status !== undefined) {
      const currentStatus = existing.status || 'upcoming';
      const allowedNext = VALID_STATUS_TRANSITIONS[currentStatus];
      if (allowedNext && !allowedNext.has(updateData.status)) {
        throw validationErrorHandler({
          array: () => [{ msg: `Invalid status transition from ${currentStatus} to ${updateData.status}` }],
        });
      }
    }

    if (existing && updateData.maxParticipants !== undefined) {
      const activeRegistrations = (existing.registrations || []).filter(
        (reg) => reg.attendanceStatus !== 'cancelled'
      ).length;
      const effectiveRegistered = Math.max(Number(existing.currentParticipants || 0), activeRegistrations);
      if (updateData.maxParticipants < effectiveRegistered) {
        throw validationErrorHandler({
          array: () => [{
            msg: `Cannot reduce capacity (${updateData.maxParticipants}) below current registered participants (${effectiveRegistered})`,
          }],
        });
      }
    }

    if (existing) {
      const nextTitle = updateData.title !== undefined ? updateData.title : existing.title;
      const nextInstructorId = updateData.instructorId !== undefined ? updateData.instructorId : existing.instructorId;
      const nextStatus = updateData.status !== undefined ? updateData.status : existing.status;
      if (nextStatus !== 'cancelled' && (updateData.title !== undefined || updateData.startDate !== undefined || updateData.instructorId !== undefined)) {
        const duplicate = await findDuplicateWorkshop({
          title: nextTitle,
          startDate: nextStart,
          instructorId: nextInstructorId,
          excludeId: req.params.id,
        });
        if (duplicate) {
          throw conflictErrorHandler('A workshop with the same title, instructor, and start date already exists');
        }
      }
    }

    const updated = await Workshop.findByIdAndUpdate(req.params.id, updateData, { new: true, runValidators: true });
    if (!updated) throw notFoundErrorHandler('Workshop');
    res.json({ success: true, message: 'Workshop updated', data: { item: updated } });
  })
);

router.delete('/:id', verifyToken, requireMentor, [param('id').isMongoId().withMessage('Invalid workshop ID')], asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) throw validationErrorHandler(errors);
  const deleted = await Workshop.findByIdAndDelete(req.params.id);
  if (!deleted) throw notFoundErrorHandler('Workshop');
  res.json({ success: true, message: 'Workshop deleted' });
}));

router.post(
  '/:id/register',
  verifyToken,
  requireStudent,
  [param('id').isMongoId().withMessage('Invalid workshop ID')],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const updated = await Workshop.findOneAndUpdate(
      {
        _id: req.params.id,
        status: { $in: ['upcoming', 'ongoing'] },
        'registrations.userId': { $ne: req.user.id },
        $expr: { $lt: ['$currentParticipants', '$maxParticipants'] },
      },
      {
        $push: { registrations: { userId: req.user.id, attendanceStatus: 'registered' } },
        $inc: { currentParticipants: 1 },
      },
      { new: true, runValidators: true }
    );

    if (!updated) {
      const existing = await Workshop.findById(req.params.id).select('status registrations maxParticipants currentParticipants');
      if (!existing) throw notFoundErrorHandler('Workshop');
      if (!['upcoming', 'ongoing'].includes(existing.status)) {
        return res.status(400).json({
          success: false,
          message: 'Workshop is not open for registration',
        });
      }
      const alreadyRegistered = (existing.registrations || []).some(
        (r) => String(r.userId) === String(req.user.id)
      );
      if (alreadyRegistered) {
        return res.status(409).json({
          success: false,
          message: 'You are already registered for this workshop',
        });
      }
      return res.status(409).json({
        success: false,
        message: 'Workshop has reached maximum capacity',
      });
    }

    try { await sendWorkshopRegistrationEmail({ workshop: updated, userEmail: req.user.email }); } catch (_) { /* ignore email failure */ }
    res.status(201).json({
      success: true,
      message: 'Registered',
      data: {
        currentParticipants: updated.currentParticipants,
        maxParticipants: updated.maxParticipants,
      },
    });
  })
);

router.delete(
  '/:id/register',
  verifyToken,
  requireStudent,
  [param('id').isMongoId().withMessage('Invalid workshop ID')],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const updated = await Workshop.findOneAndUpdate(
      {
        _id: req.params.id,
        'registrations.userId': req.user.id,
      },
      {
        $pull: { registrations: { userId: req.user.id } },
        $inc: { currentParticipants: -1 },
      },
      { new: true }
    );

    if (!updated) {
      const existing = await Workshop.findById(req.params.id).select('_id');
      if (!existing) throw notFoundErrorHandler('Workshop');
      return res.status(400).json({
        success: false,
        message: 'You are not registered for this workshop',
      });
    }

    if (updated.currentParticipants < 0) {
      updated.currentParticipants = 0;
      await Workshop.updateOne({ _id: updated._id }, { $set: { currentParticipants: 0 } });
    }

    res.json({
      success: true,
      message: 'Unregistered',
      data: { currentParticipants: updated.currentParticipants },
    });
  })
);

module.exports = router;
