const express = require('express');
const mongoose = require('mongoose');
const { body, param, query, validationResult } = require('express-validator');
const router = express.Router();
const { optionalAuth, verifyToken, requireTeamMember, requireAdminPageAccess } = require('../middleware/auth');
const { sendInventoryCheckoutEmail } = require('../services/emailService');
const Equipment = require('../models/Equipment');
const EquipmentCategory = require('../models/EquipmentCategory');
const {
  asyncHandler,
  validationErrorHandler,
  notFoundErrorHandler,
  conflictErrorHandler,
  authorizationErrorHandler,
} = require('../middleware/errorHandler');
const logger = require('../utils/logger');
const { computeEquipmentStatus, MANUAL_EQUIPMENT_STATUSES } = require('../utils/equipmentStatus');

async function syncEquipmentStatus(equipmentDoc, session) {
  if (!equipmentDoc) return;
  const nextStatus = computeEquipmentStatus(
    equipmentDoc.currentQuantity,
    equipmentDoc.minQuantity,
    equipmentDoc.status
  );
  if (nextStatus !== equipmentDoc.status) {
    equipmentDoc.status = nextStatus;
    if (typeof Equipment.updateOne === 'function') {
      await Equipment.updateOne(
        { _id: equipmentDoc._id },
        { $set: { status: nextStatus } },
        session ? { session } : undefined
      );
    }
  }
}

const equipmentFields = [
  'name', 'description', 'categoryId', 'modelNumber', 'serialNumber', 'manufacturer',
  'purchaseDate', 'purchasePrice', 'currentQuantity', 'minQuantity', 'maxQuantity',
  'location', 'status', 'imageUrl', 'specifications', 'maintenanceSchedule',
  'lastMaintenanceDate', 'nextMaintenanceDate',
];

const equipmentOptionalValidators = [
  body('name').optional().isString().trim().isLength({ min: 2, max: 255 }),
  body('description').optional({ nullable: true }).isString().trim().isLength({ max: 2000 }),
  body('categoryId').optional().isMongoId(),
  body('modelNumber').optional({ nullable: true }).isString().trim().isLength({ max: 100 }),
  body('serialNumber').optional({ nullable: true }).isString().trim().isLength({ max: 100 }),
  body('manufacturer').optional({ nullable: true }).isString().trim().isLength({ max: 100 }),
  body('purchaseDate').optional({ nullable: true }).isISO8601().toDate(),
  body('purchasePrice').optional({ nullable: true }).isFloat({ min: 0 }).toFloat(),
  body('currentQuantity').optional().isInt({ min: 0 }).toInt(),
  body('minQuantity').optional().isInt({ min: 0 }).toInt(),
  body('maxQuantity').optional({ nullable: true }).isInt({ min: 0 }).toInt(),
  body('location').optional({ nullable: true }).isString().trim().isLength({ max: 255 }),
  body('status').optional().isIn(['available', 'low_stock', 'out_of_stock', 'maintenance', 'retired']),
  body('imageUrl').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
  body('specifications').optional().isObject(),
  body('maintenanceSchedule').optional({ nullable: true }).isString().trim().isLength({ max: 1000 }),
  body('lastMaintenanceDate').optional({ nullable: true }).isISO8601().toDate(),
  body('nextMaintenanceDate').optional({ nullable: true }).isISO8601().toDate(),
];

function pickEquipmentFields(input) {
  return Object.fromEntries(equipmentFields
    .filter((field) => Object.prototype.hasOwnProperty.call(input, field))
    .map((field) => [field, input[field]]));
}

// TODO: Implement inventory routes
// - GET /api/inventory/equipment - List equipment
// - GET /api/inventory/equipment/:id - Get equipment details
// - POST /api/inventory/equipment - Create equipment
// - PUT /api/inventory/equipment/:id - Update equipment
// - DELETE /api/inventory/equipment/:id - Delete equipment
// - GET /api/inventory/categories - List equipment categories
// - POST /api/inventory/equipment/:id/checkout - Checkout equipment
// - PUT /api/inventory/equipment/:id/return - Return equipment
// - POST /api/inventory/equipment/:id/urgent-checkout - Urgent checkout (records even if stock insufficient)

// GET /api/inventory - Public route metadata
router.get('/', (_req, res) => {
  res.json({
    success: true,
    message: 'Inventory route',
    data: {
      endpoints: [
        'GET /api/inventory/equipment - List equipment',
        'GET /api/inventory/categories - List equipment categories'
      ]
    }
  });
});

router.get('/upload-permission', verifyToken, requireAdminPageAccess('inventory'), (req, res) => {
  res.set('Cache-Control', 'no-store').json({ success: true, data: { canUpload: true } });
});

// Equipment list with filters
router.get(
  '/equipment',
  optionalAuth,
  [
    query('categoryId').optional().isMongoId(),
    query('status').optional().isIn(['available', 'low_stock', 'out_of_stock', 'maintenance', 'retired']),
    query('q').optional().isString().trim().isLength({ max: 100 }),
    query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
    query('skip').optional().isInt({ min: 0 }).toInt(),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    const { categoryId, status, q, limit = 20, skip = 0 } = req.query;
    const filter = {};
    if (categoryId) filter.categoryId = categoryId;
    if (status) filter.status = status;
    if (q) filter.name = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
    const [items, total] = await Promise.all([
      Equipment.find(filter).limit(limit).skip(skip).sort({ createdAt: -1 }),
      Equipment.countDocuments(filter),
    ]);
    res.json({ success: true, data: { items, pagination: { total, limit, skip, hasMore: total > skip + items.length } } });
  })
);

// Equipment get by id
router.get(
  '/equipment/:id',
  [param('id').isMongoId()],
  asyncHandler(async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return next(validationErrorHandler(errors));
    return next();
  }),
  asyncHandler(async (req, res) => {
    const eq = await Equipment.findById(req.params.id);
    if (!eq) throw notFoundErrorHandler('Equipment');
    res.json({ success: true, data: { item: eq } });
  })
);

// Component management is handled through the admin dashboard.
router.post(
  '/equipment',
  verifyToken,
  requireAdminPageAccess('inventory'),
  [
    body('name').isString().trim().isLength({ min: 2, max: 255 }),
    body('categoryId').isMongoId(),
    ...equipmentOptionalValidators,
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    if (!(await EquipmentCategory.exists({ _id: req.body.categoryId }))) throw notFoundErrorHandler('Category');
    const payload = pickEquipmentFields(req.body);
    payload.status = computeEquipmentStatus(payload.currentQuantity, payload.minQuantity, payload.status);
    const created = await Equipment.create(payload);
    res.status(201).json({ success: true, message: 'Equipment created', data: { item: created } });
  })
);

router.put(
  '/equipment/:id',
  verifyToken,
  requireAdminPageAccess('inventory'),
  [param('id').isMongoId(), ...equipmentOptionalValidators],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    const changes = pickEquipmentFields(req.body);
    if (!Object.keys(changes).length) return res.status(400).json({ success: false, message: 'At least one equipment field is required' });
    if (changes.categoryId && !(await EquipmentCategory.exists({ _id: changes.categoryId }))) throw notFoundErrorHandler('Category');
    const existing = await Equipment.findById(req.params.id).select('currentQuantity minQuantity status');
    if (!existing) throw notFoundErrorHandler('Equipment');
    const nextQty = changes.currentQuantity !== undefined ? changes.currentQuantity : existing.currentQuantity;
    const nextMinQty = changes.minQuantity !== undefined ? changes.minQuantity : existing.minQuantity;
    const targetStatus = changes.status !== undefined ? changes.status : existing.status;
    if (!MANUAL_EQUIPMENT_STATUSES.has(targetStatus)) {
      changes.status = computeEquipmentStatus(nextQty, nextMinQty, targetStatus);
    }
    const updated = await Equipment.findByIdAndUpdate(req.params.id, changes, { new: true, runValidators: true });
    if (!updated) throw notFoundErrorHandler('Equipment');
    res.json({ success: true, message: 'Equipment updated', data: { item: updated } });
  })
);

router.delete(
  '/equipment/:id',
  verifyToken,
  requireAdminPageAccess('inventory'),
  [param('id').isMongoId()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    const deleted = await Equipment.findByIdAndDelete(req.params.id);
    if (!deleted) throw notFoundErrorHandler('Equipment');
    res.json({ success: true, message: 'Equipment deleted' });
  })
);

const canManageOtherCheckouts = (user) => {
  if (!user) return false;
  const userPermissions = user.permissions || [];
  return (
    user.role === 'admin' ||
    userPermissions.includes('system:admin') ||
    userPermissions.includes('manage:inventory') ||
    (Array.isArray(user.subroles) && user.subroles.includes('inventory_manager'))
  );
};

const isPositiveInteger = (value) => {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 1 || value > 100000) {
      throw new Error('Quantity must be a positive integer between 1 and 100000');
    }
    return true;
  }
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 100000) {
      return true;
    }
  }
  throw new Error('Quantity must be a positive integer between 1 and 100000');
};

const getIdempotencyKey = (req) => {
  const raw = req.get('Idempotency-Key') || req.body?.idempotencyKey;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 128) : null;
};

// POST /api/inventory/equipment/:id/checkout - Checkout equipment (team members+)
router.post(
  '/equipment/:id/checkout',
  verifyToken,
  requireTeamMember,
  [
    param('id').isMongoId().withMessage('Invalid equipment ID'),
    body('quantity').custom(isPositiveInteger).toInt(),
    body('userId').optional().isMongoId().withMessage('Invalid user ID'), // If admin/inventory manager checking out for someone else
    body('expectedReturnDate').optional().isISO8601().toDate(),
    body('projectId').optional().isMongoId().withMessage('Invalid project ID'), // If for a project
    body('checkoutNotes').optional().isString().isLength({ max: 1000 }),
    body('idempotencyKey').optional().isString().trim().isLength({ min: 1, max: 128 }),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const quantity = Number(req.body.quantity);
    if (req.body.userId && String(req.body.userId) !== String(req.user.id) && !canManageOtherCheckouts(req.user)) {
      throw authorizationErrorHandler('Access denied. Only admins or inventory managers can check out equipment for another user.');
    }
    const checkoutUserId = req.body.userId || req.user.id; // Allow admins/inventory managers to checkout for others
    const expectedReturnDate = req.body.expectedReturnDate ? new Date(req.body.expectedReturnDate) : null;
    const projectId = req.body.projectId || null;
    const checkoutNotes = req.body.checkoutNotes || null;
    const idempotencyKey = getIdempotencyKey(req);

    if (idempotencyKey && typeof Equipment.findOne === 'function') {
      const duplicateEquipment = await Equipment.findOne({
        _id: req.params.id,
        'checkouts.idempotencyKey': idempotencyKey,
      }).select('name currentQuantity checkouts');
      if (duplicateEquipment) {
        const existingCheckout = (duplicateEquipment.checkouts || []).find(
          (c) => c.idempotencyKey === idempotencyKey
        );
        if (existingCheckout) {
          return res.status(200).json({
            success: true,
            message: 'Equipment checkout already recorded',
            data: {
              checkout: {
                id: existingCheckout._id,
                userId: existingCheckout.userId,
                userName: existingCheckout.userNameSnapshot,
                quantity: existingCheckout.quantity,
                checkoutDate: existingCheckout.checkoutDate,
                expectedReturnDate: existingCheckout.expectedReturnDate,
                projectId: existingCheckout.projectId,
                projectName: existingCheckout.projectName,
                status: existingCheckout.status,
              },
              equipment: {
                id: duplicateEquipment._id,
                name: duplicateEquipment.name,
                currentQuantity: duplicateEquipment.currentQuantity,
              },
            },
          });
        }
      }
    }

    // Get user info for snapshot
    const User = require('../models/User');
    const checkoutUser = await User.findById(checkoutUserId).select('firstName lastName email');
    if (!checkoutUser) throw notFoundErrorHandler('User');

    // Get project info if provided
    let projectName = null;
    if (projectId) {
      const Project = require('../models/Project');
      const project = await Project.findById(projectId).select('title');
      if (project) projectName = project.title;
    }

    // Create checkout record
    const checkoutId = new mongoose.Types.ObjectId();
    const checkoutData = {
      _id: checkoutId,
      userId: checkoutUserId,
      quantity,
      checkoutDate: new Date(),
      expectedReturnDate,
      checkoutNotes,
      status: projectId ? 'project_use' : 'checked_out',
      projectId,
      projectName,
      userNameSnapshot: `${checkoutUser.firstName} ${checkoutUser.lastName}`.trim() || checkoutUser.email,
      checkedOutBy: req.user.id, // Track who processed the checkout
      ...(idempotencyKey ? { idempotencyKey } : {}),
    };

    const checkoutUpdateFilter = {
      _id: req.params.id,
      currentQuantity: { $gte: quantity },
      ...(idempotencyKey ? { 'checkouts.idempotencyKey': { $ne: idempotencyKey } } : {}),
    };

    // Atomically decrement stock only when sufficient quantity is available
    const updatedEquipment = await Equipment.findOneAndUpdate(
      checkoutUpdateFilter,
      {
        $inc: { currentQuantity: -quantity },
        $push: { checkouts: checkoutData },
      },
      { new: true, runValidators: true }
    );

    if (!updatedEquipment) {
      const existing = await Equipment.findById(req.params.id).select('currentQuantity');
      if (!existing) throw notFoundErrorHandler('Equipment');
      return res.status(400).json({
        success: false,
        message: 'Insufficient quantity available',
        data: { available: existing.currentQuantity, requested: quantity }
      });
    }

    await syncEquipmentStatus(updatedEquipment);

    // Send email notification
    try {
      await sendInventoryCheckoutEmail({
        equipment: updatedEquipment,
        userEmail: checkoutUser.email,
        quantity,
        expectedReturnDate,
      });
    } catch (emailError) {
      logger.warn('Failed to send checkout email', { error: emailError.message });
    }

    res.status(201).json({
      success: true,
      message: 'Equipment checked out successfully',
      data: {
        checkout: {
          id: checkoutId,
          userId: checkoutUserId,
          userName: checkoutData.userNameSnapshot,
          quantity,
          checkoutDate: checkoutData.checkoutDate,
          expectedReturnDate,
          projectId,
          projectName,
          status: checkoutData.status,
        },
        equipment: {
          id: updatedEquipment._id,
          name: updatedEquipment.name,
          currentQuantity: updatedEquipment.currentQuantity,
        },
      },
    });
  })
);

// Urgent checkout: records usage even when stock is insufficient
router.post(
  '/equipment/:id/urgent-checkout',
  verifyToken,
  requireTeamMember,
  [
    param('id').isMongoId().withMessage('Invalid equipment ID'),
    body('quantity').optional().custom(isPositiveInteger).toInt(),
    body('userId').optional().isMongoId().withMessage('Invalid user ID'),
    body('expectedReturnDate').optional().isISO8601().toDate(),
    body('projectId').optional().isMongoId().withMessage('Invalid project ID'),
    body('notes').optional().isString().isLength({ max: 1000 }),
    body('checkoutNotes').optional().isString().isLength({ max: 1000 }),
    body('idempotencyKey').optional().isString().trim().isLength({ min: 1, max: 128 }),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const canActForOther = canManageOtherCheckouts(req.user);
    const requested = req.body.quantity !== undefined ? Number(req.body.quantity) : 1;
    const checkoutUserId = (canActForOther && req.body.userId) ? req.body.userId : req.user.id;
    const expectedReturnDate = req.body.expectedReturnDate || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const projectId = req.body.projectId || null;
    const checkoutNotes = req.body.checkoutNotes ?? req.body.notes ?? null;
    const idempotencyKey = getIdempotencyKey(req);

    if (idempotencyKey && typeof Equipment.findOne === 'function') {
      const duplicateEquipment = await Equipment.findOne({
        _id: req.params.id,
        'checkouts.idempotencyKey': idempotencyKey,
      }).select('currentQuantity checkouts');
      if (duplicateEquipment) {
        const existingCheckout = (duplicateEquipment.checkouts || []).find(
          (c) => c.idempotencyKey === idempotencyKey
        );
        if (existingCheckout) {
          return res.status(200).json({
            success: true,
            message: 'Urgent checkout already recorded',
            data: {
              currentQuantity: duplicateEquipment.currentQuantity,
              requestedQuantity: existingCheckout.requestedQuantity ?? existingCheckout.quantity,
              fulfilledQuantity: existingCheckout.fulfilledQuantity ?? existingCheckout.quantity,
              overdrawnQuantity: existingCheckout.overdrawnQuantity ?? 0,
            },
          });
        }
      }
    }

    let userNameSnapshot = [req.user.firstName, req.user.lastName].filter(Boolean).join(' ') || req.user.email;
    if (String(checkoutUserId) !== String(req.user.id)) {
      const User = require('../models/User');
      const targetUser = await User.findById(checkoutUserId).select('firstName lastName email');
      if (!targetUser) throw notFoundErrorHandler('User');
      userNameSnapshot = `${targetUser.firstName} ${targetUser.lastName}`.trim() || targetUser.email;
    }

    let projectName = null;
    if (projectId) {
      const Project = require('../models/Project');
      const project = await Project.findById(projectId).select('title');
      if (project) projectName = project.title;
    }

    let updatedEquipment = null;
    let fulfilled = 0;
    let overdrawn = requested;

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const equipment = await Equipment.findById(req.params.id).select('currentQuantity');
      if (!equipment) throw notFoundErrorHandler('Equipment');

      const availableNow = Math.max(0, Number(equipment.currentQuantity || 0));
      fulfilled = Math.min(requested, availableNow);
      overdrawn = Math.max(0, requested - fulfilled);

      updatedEquipment = await Equipment.findOneAndUpdate(
        {
          _id: req.params.id,
          currentQuantity: availableNow,
          ...(idempotencyKey ? { 'checkouts.idempotencyKey': { $ne: idempotencyKey } } : {}),
        },
        {
          $inc: { currentQuantity: -fulfilled },
          $push: {
            checkouts: {
              userId: checkoutUserId,
              quantity: requested,
              expectedReturnDate,
              checkoutNotes,
              status: projectId ? 'project_use' : 'checked_out',
              ...(projectId ? { projectId, projectName } : {}),
              isUrgent: true,
              requestedQuantity: requested,
              fulfilledQuantity: fulfilled,
              overdrawnQuantity: overdrawn,
              userNameSnapshot,
              checkedOutBy: req.user.id,
              ...(idempotencyKey ? { idempotencyKey } : {}),
            },
          },
        },
        { new: true, runValidators: true }
      );

      if (updatedEquipment) break;
    }

    if (!updatedEquipment) {
      throw conflictErrorHandler('Concurrent inventory update detected; please retry urgent checkout');
    }

    await syncEquipmentStatus(updatedEquipment);

    res.status(201).json({
      success: true,
      message: 'Urgent checkout recorded',
      data: {
        currentQuantity: updatedEquipment.currentQuantity,
        requestedQuantity: requested,
        fulfilledQuantity: fulfilled,
        overdrawnQuantity: overdrawn,
      },
    });
  })
);

// PUT /api/inventory/equipment/:id/return - Return equipment (team members+)
router.put(
  '/equipment/:id/return',
  verifyToken,
  requireTeamMember,
  [
    param('id').isMongoId().withMessage('Invalid equipment ID'),
    body('checkoutId').optional().isMongoId().withMessage('Invalid checkout ID'),
    body('returnNotes').optional().isString().isLength({ max: 1000 }),
    body('quantity').optional().custom(isPositiveInteger).toInt(), // Allow partial returns
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const equipment = await Equipment.findById(req.params.id);
    if (!equipment) throw notFoundErrorHandler('Equipment');

    // Find checkout to return
    let checkoutIdx = -1;
    if (req.body.checkoutId) {
      checkoutIdx = equipment.checkouts.findIndex(c => String(c._id) === String(req.body.checkoutId));
    } else {
      // Find last active checkout by this user
      for (let i = equipment.checkouts.length - 1; i >= 0; i -= 1) {
        const c = equipment.checkouts[i];
        if (String(c.userId) === String(req.user.id) && ['checked_out', 'overdue', 'project_use'].includes(c.status)) {
          checkoutIdx = i;
          break;
        }
      }
    }

    if (checkoutIdx === -1) {
      return res.status(404).json({
        success: false,
        message: 'Active checkout not found',
      });
    }

    const checkout = equipment.checkouts[checkoutIdx];

    // Restrict returns to the checkout owner or authorized admin/inventory manager
    const isCheckoutOwner = String(checkout.userId) === String(req.user.id);
    if (!isCheckoutOwner && !canManageOtherCheckouts(req.user)) {
      throw authorizationErrorHandler('Access denied. You can only return your own checkouts.');
    }

    // Check if already returned or not active
    if (checkout.status === 'returned') {
      return res.status(400).json({
        success: false,
        message: 'This checkout has already been returned',
      });
    }
    if (!['checked_out', 'overdue', 'project_use'].includes(checkout.status)) {
      return res.status(400).json({
        success: false,
        message: 'This checkout is not active and cannot be returned',
      });
    }

    // Handle partial returns
    const returnQuantity = req.body.quantity !== undefined ? req.body.quantity : checkout.quantity;
    if (returnQuantity > checkout.quantity) {
      return res.status(400).json({
        success: false,
        message: `Cannot return more than checked out. Checked out: ${checkout.quantity}, attempting to return: ${returnQuantity}`,
      });
    }

    const originalStatus = checkout.status;
    const originalQuantity = checkout.quantity;
    const targetCheckoutId = checkout._id;
    const actualReturnDate = new Date();
    const returnNotes = req.body.returnNotes || checkout.returnNotes;

    // For urgent checkouts, only fulfilledQuantity was actually deducted from stock.
    // Never credit overdrawn units back into currentQuantity.
    const isUrgentCheckout = Boolean(checkout.isUrgent) || typeof checkout.fulfilledQuantity === 'number';
    const availableFulfilled = isUrgentCheckout
      ? Math.max(0, Math.min(originalQuantity, Number(checkout.fulfilledQuantity || 0)))
      : originalQuantity;
    const stockCredit = Math.min(returnQuantity, availableFulfilled);

    const activeCheckoutFilter = {
      _id: req.params.id,
      checkouts: {
        $elemMatch: {
          _id: targetCheckoutId,
          status: { $in: ['checked_out', 'overdue', 'project_use'] },
          quantity: originalQuantity,
        },
      },
    };

    let updatedEquipment;

    if (returnQuantity < originalQuantity) {
      // Partial return requires updating the existing checkout element and pushing a new remaining record atomically
      const remainingQuantity = originalQuantity - returnQuantity;
      const checkoutObj = typeof checkout.toObject === 'function' ? checkout.toObject() : { ...checkout };
      const remainingFulfilled = isUrgentCheckout ? Math.max(0, availableFulfilled - stockCredit) : undefined;
      const remainingCheckout = {
        ...checkoutObj,
        _id: new mongoose.Types.ObjectId(),
        quantity: remainingQuantity,
        ...(isUrgentCheckout
          ? {
              fulfilledQuantity: remainingFulfilled,
              overdrawnQuantity: Math.max(0, remainingQuantity - remainingFulfilled),
            }
          : {}),
        status: originalStatus === 'project_use' ? 'project_use' : 'checked_out',
        actualReturnDate: undefined,
        returnNotes: undefined,
        returnedBy: undefined,
      };

      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          const returnedStep = await Equipment.findOneAndUpdate(
            activeCheckoutFilter,
            {
              $inc: {
                currentQuantity: stockCredit,
                'checkouts.$.quantity': -returnQuantity,
              },
              $set: {
                'checkouts.$.status': 'returned',
                'checkouts.$.actualReturnDate': actualReturnDate,
                'checkouts.$.returnNotes': returnNotes,
                'checkouts.$.returnedBy': req.user.id,
              },
            },
            { new: true, session, runValidators: true }
          );

          if (!returnedStep) {
            throw conflictErrorHandler('This checkout has already been returned or modified concurrently');
          }

          updatedEquipment = await Equipment.findOneAndUpdate(
            { _id: req.params.id },
            { $push: { checkouts: remainingCheckout } },
            { new: true, session, runValidators: true }
          );
          await syncEquipmentStatus(updatedEquipment, session);
        });
      } finally {
        await session.endSession();
      }
    } else {
      // Full return: single-document atomic update prevents double-crediting
      updatedEquipment = await Equipment.findOneAndUpdate(
        activeCheckoutFilter,
        {
          $inc: { currentQuantity: stockCredit },
          $set: {
            'checkouts.$.status': 'returned',
            'checkouts.$.actualReturnDate': actualReturnDate,
            'checkouts.$.returnNotes': returnNotes,
            'checkouts.$.returnedBy': req.user.id,
          },
        },
        { new: true, runValidators: true }
      );

      if (!updatedEquipment) {
        throw conflictErrorHandler('This checkout has already been returned or modified concurrently');
      }

      await syncEquipmentStatus(updatedEquipment);
    }

    res.json({
      success: true,
      message: 'Equipment returned successfully',
      data: {
        checkout: {
          id: targetCheckoutId,
          returnedQuantity: returnQuantity,
          actualReturnDate,
          status: 'returned',
        },
        equipment: {
          id: updatedEquipment._id,
          name: updatedEquipment.name,
          currentQuantity: updatedEquipment.currentQuantity,
        },
      },
    });
  })
);

function toObjectId(value) {
  if (!value || !mongoose.isValidObjectId(value)) return null;
  return new mongoose.Types.ObjectId(String(value));
}

async function queryCheckouts({ equipmentId, userId, projectId, status, limit = 20, skip = 0 }) {
  const parsedLimit = parseInt(limit, 10) || 20;
  const parsedSkip = parseInt(skip, 10) || 0;

  const docMatch = { 'checkouts.0': { $exists: true } };
  const subMatch = {};

  if (equipmentId) {
    const eqObjId = toObjectId(equipmentId);
    if (!eqObjId) {
      return { items: [], pagination: { total: 0, limit: parsedLimit, skip: parsedSkip, hasMore: false } };
    }
    docMatch._id = eqObjId;
  }

  if (userId) {
    const userObjId = toObjectId(userId);
    if (!userObjId) {
      return { items: [], pagination: { total: 0, limit: parsedLimit, skip: parsedSkip, hasMore: false } };
    }
    docMatch['checkouts.userId'] = userObjId;
    subMatch['checkouts.userId'] = userObjId;
  }

  if (projectId) {
    const projectObjId = toObjectId(projectId);
    if (!projectObjId) {
      return { items: [], pagination: { total: 0, limit: parsedLimit, skip: parsedSkip, hasMore: false } };
    }
    docMatch['checkouts.projectId'] = projectObjId;
    subMatch['checkouts.projectId'] = projectObjId;
  }

  if (status) {
    docMatch['checkouts.status'] = status;
    subMatch['checkouts.status'] = status;
  }

  const pipeline = [
    { $match: docMatch },
    { $project: { name: 1, checkouts: 1 } },
    { $unwind: '$checkouts' },
  ];

  if (Object.keys(subMatch).length > 0) {
    pipeline.push({ $match: subMatch });
  }

  pipeline.push(
    { $sort: { 'checkouts.checkoutDate': -1 } },
    {
      $facet: {
        metadata: [{ $count: 'total' }],
        items: [
          { $skip: parsedSkip },
          { $limit: parsedLimit },
          {
            $replaceRoot: {
              newRoot: {
                $mergeObjects: [
                  '$checkouts',
                  {
                    equipmentId: '$_id',
                    equipmentName: '$name',
                  },
                ],
              },
            },
          },
        ],
      },
    }
  );

  const aggResult = await Equipment.aggregate(pipeline);
  const total = aggResult[0]?.metadata?.[0]?.total || 0;
  const items = aggResult[0]?.items || [];

  return {
    items,
    pagination: {
      total,
      limit: parsedLimit,
      skip: parsedSkip,
      hasMore: total > parsedSkip + items.length,
    },
  };
}

// GET /api/inventory/checkouts - List all checkouts with filters (team members+)
router.get(
  '/checkouts',
  verifyToken,
  requireTeamMember,
  [
    query('equipmentId').optional().isString(),
    query('userId').optional().isString(),
    query('projectId').optional().isString(),
    query('status').optional().isIn(['checked_out', 'returned', 'overdue', 'lost', 'project_use']),
    query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
    query('skip').optional().isInt({ min: 0 }).toInt(),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const { equipmentId, userId, projectId, status, limit = 20, skip = 0 } = req.query;
    const data = await queryCheckouts({ equipmentId, userId, projectId, status, limit, skip });

    res.json({
      success: true,
      data,
    });
  })
);

// GET /api/inventory/checkouts/my - Get current user's checkout history (team members+)
router.get(
  '/checkouts/my',
  verifyToken,
  requireTeamMember,
  [
    query('status').optional().isIn(['checked_out', 'returned', 'overdue', 'lost', 'project_use']),
    query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
    query('skip').optional().isInt({ min: 0 }).toInt(),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const { status, limit = 20, skip = 0 } = req.query;
    const data = await queryCheckouts({ userId: req.user.id, status, limit, skip });

    res.json({
      success: true,
      data,
    });
  })
);

// GET /api/inventory/equipment/:id/checkouts - Get all checkouts for specific equipment (team members+)
router.get(
  '/equipment/:id/checkouts',
  verifyToken,
  requireTeamMember,
  [
    param('id').isString(),
    query('status').optional().isIn(['checked_out', 'returned', 'overdue', 'lost', 'project_use']),
    query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
    query('skip').optional().isInt({ min: 0 }).toInt(),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const equipment = await Equipment.findById(req.params.id).select('name checkouts');
    if (!equipment) throw notFoundErrorHandler('Equipment');

    let checkouts = equipment.checkouts.map(c => c.toObject());

    // Filter by status if provided
    if (req.query.status) {
      checkouts = checkouts.filter(c => c.status === req.query.status);
    }

    // Sort by checkout date (newest first)
    checkouts.sort((a, b) => new Date(b.checkoutDate) - new Date(a.checkoutDate));

    // Paginate
    const total = checkouts.length;
    const limit = parseInt(req.query.limit || 20);
    const skip = parseInt(req.query.skip || 0);
    const paginatedCheckouts = checkouts.slice(skip, skip + limit);

    res.json({
      success: true,
      data: {
        equipment: {
          id: equipment._id,
          name: equipment.name,
        },
        items: paginatedCheckouts,
        pagination: {
          total,
          limit,
          skip,
          hasMore: total > skip + paginatedCheckouts.length,
        },
      },
    });
  })
);

// GET /api/inventory/equipment/:id/checkouts/active - Get active checkouts for equipment (team members+)
router.get(
  '/equipment/:id/checkouts/active',
  verifyToken,
  requireTeamMember,
  [param('id').isString()],
  asyncHandler(async (req, res) => {
    const equipment = await Equipment.findById(req.params.id).select('name checkouts');
    if (!equipment) throw notFoundErrorHandler('Equipment');

    const activeCheckouts = equipment.checkouts
      .filter(c => ['checked_out', 'overdue', 'project_use'].includes(c.status))
      .map(c => c.toObject());

    // Sort by checkout date (newest first)
    activeCheckouts.sort((a, b) => new Date(b.checkoutDate) - new Date(a.checkoutDate));

    res.json({
      success: true,
      data: {
        equipment: {
          id: equipment._id,
          name: equipment.name,
        },
        activeCheckouts,
        count: activeCheckouts.length,
      },
    });
  })
);

// GET /api/inventory/checkouts/:checkoutId - Get specific checkout details (team members+)
router.get(
  '/checkouts/:checkoutId',
  verifyToken,
  requireTeamMember,
  [param('checkoutId').isString()],
  asyncHandler(async (req, res) => {
    const checkoutObjectId = toObjectId(req.params.checkoutId);
    if (!checkoutObjectId) {
      throw notFoundErrorHandler('Checkout');
    }

    const equipment = await Equipment.findOne(
      { 'checkouts._id': checkoutObjectId },
      { name: 1, categoryId: 1, 'checkouts.$': 1 }
    );

    const checkout = equipment?.checkouts?.[0];
    if (!checkout) {
      throw notFoundErrorHandler('Checkout');
    }

    // Check if user has permission (must be the checkout user or admin/inventory manager)
    const isOwner = String(checkout.userId) === String(req.user.id);
    const isAdmin = req.user.role === 'admin';
    const isInventoryManager = req.user.subroles && req.user.subroles.includes('inventory_manager');

    if (!isOwner && !isAdmin && !isInventoryManager) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. You can only view your own checkouts.',
      });
    }

    const checkoutObj = typeof checkout.toObject === 'function' ? checkout.toObject() : { ...checkout };
    checkoutObj.equipmentId = equipment._id;
    checkoutObj.equipmentName = equipment.name;

    return res.json({
      success: true,
      data: {
        checkout: checkoutObj,
      },
    });
  })
);

// Categories CRUD
router.get('/categories', optionalAuth, asyncHandler(async (req, res) => {
  const items = await EquipmentCategory.find({}).sort({ name: 1 });
  res.json({ success: true, data: { items } });
}));

router.post('/categories', verifyToken, requireAdminPageAccess('inventory'), [
  body('name').isString().trim().isLength({ min: 2, max: 100 }),
  body('description').optional({ nullable: true }).isString().trim().isLength({ max: 1000 }),
  body('parentCategoryId').optional({ nullable: true, checkFalsy: true }).isMongoId(),
], asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) throw validationErrorHandler(errors);
  if (req.body.parentCategoryId && !(await EquipmentCategory.exists({ _id: req.body.parentCategoryId }))) throw notFoundErrorHandler('Parent category');
  const created = await EquipmentCategory.create({
    name: req.body.name,
    description: req.body.description,
    parentCategoryId: req.body.parentCategoryId || undefined,
  });
  res.status(201).json({ success: true, message: 'Category created', data: { item: created } });
}));

router.put('/categories/:id', verifyToken, requireAdminPageAccess('inventory'), [
  param('id').isMongoId(),
  body('name').optional().isString().trim().isLength({ min: 2, max: 100 }),
  body('description').optional({ nullable: true }).isString().trim().isLength({ max: 1000 }),
  body('parentCategoryId').optional({ nullable: true, checkFalsy: true }).isMongoId(),
], asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) throw validationErrorHandler(errors);
  const changes = {};
  ['name', 'description', 'parentCategoryId'].forEach((field) => {
    if (Object.prototype.hasOwnProperty.call(req.body, field)) changes[field] = req.body[field];
  });
  if (!Object.keys(changes).length) return res.status(400).json({ success: false, message: 'At least one category field is required' });
  if (changes.parentCategoryId && !(await EquipmentCategory.exists({ _id: changes.parentCategoryId }))) throw notFoundErrorHandler('Parent category');
  const updated = await EquipmentCategory.findByIdAndUpdate(req.params.id, changes, { new: true, runValidators: true });
  if (!updated) throw notFoundErrorHandler('Category');
  res.json({ success: true, message: 'Category updated', data: { item: updated } });
}));

router.delete('/categories/:id', verifyToken, requireAdminPageAccess('inventory'), [param('id').isMongoId()], asyncHandler(async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) throw validationErrorHandler(errors);
  const deleted = await EquipmentCategory.findByIdAndDelete(req.params.id);
  if (!deleted) throw notFoundErrorHandler('Category');
  res.json({ success: true, message: 'Category deleted' });
}));

module.exports = router;
