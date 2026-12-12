const express = require('express');
const mongoose = require('mongoose');
const { body, param, query, validationResult } = require('express-validator');
const router = express.Router();
const { optionalAuth, verifyToken, requireTeamMember, requireAdminPageAccess } = require('../middleware/auth');
const { sendInventoryCheckoutEmail, sendOverdueCheckoutReminderEmail, sendDamageLossNotificationEmail } = require('../services/emailService');
const Equipment = require('../models/Equipment');
const EquipmentCategory = require('../models/EquipmentCategory');
const InventoryAudit = require('../models/InventoryAudit');
const DecommissionRequest = require('../models/DecommissionRequest');
const NotificationService = require('../services/notificationService');
const {
  STORAGE_LOCATIONS,
  SAFETY_TAG_RULES,
  normalizeStorageLocation,
} = require('../config/inventoryLocations');
const {
  hasFullAdminAccess,
  hasAdminPagePermission,
  hasSubrole,
} = require('../config/adminPermissions');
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
  'purchaseDate', 'purchasePrice', 'unitValue', 'condition', 'safetyTag', 'safetyTags',
  'currentQuantity', 'minQuantity', 'maxQuantity',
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
  body('unitValue').optional({ nullable: true }).isFloat({ min: 0 }).toFloat(),
  body('condition').optional().isIn(['new', 'good', 'needs_repair', 'damaged', 'decommissioned']),
  body('safetyTag').optional().isIn(['none', 'lithium', 'high_voltage', 'chemical']),
  body('safetyTags').optional().isArray({ max: 5 }),
  body('safetyTags.*').optional().isIn(['lithium', 'high_voltage', 'chemical']),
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

function normalizeEquipmentPayload(payload) {
  const normalized = { ...payload };
  if (normalized.unitValue !== undefined && normalized.purchasePrice === undefined) {
    normalized.purchasePrice = normalized.unitValue;
  } else if (normalized.purchasePrice !== undefined && normalized.unitValue === undefined) {
    normalized.unitValue = normalized.purchasePrice;
  }
  if (Array.isArray(normalized.safetyTags)) {
    normalized.safetyTags = Array.from(new Set(normalized.safetyTags.filter(Boolean)));
    normalized.safetyTag = normalized.safetyTags[0] || 'none';
  } else if (normalized.safetyTag !== undefined) {
    normalized.safetyTags = normalized.safetyTag && normalized.safetyTag !== 'none' ? [normalized.safetyTag] : [];
  }
  if (normalized.location !== undefined) {
    normalized.location = normalizeStorageLocation(normalized.location);
  }
  return normalized;
}

function canViewAdminInventory(user) {
  return Boolean(user && (hasFullAdminAccess(user) || hasAdminPagePermission(user, 'inventory')));
}

function canEditInventory(user) {
  return Boolean(user && (hasFullAdminAccess(user) || hasSubrole(user, 'inventory_manager')));
}

function sanitizeEquipmentForMember(doc) {
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  delete obj.purchasePrice;
  delete obj.unitValue;
  delete obj.checkouts;
  return obj;
}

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

router.get('/locations', optionalAuth, (_req, res) => {
  res.json({
    success: true,
    data: {
      locations: STORAGE_LOCATIONS,
      safetyTagRules: SAFETY_TAG_RULES,
    },
  });
});

// Equipment list with filters
router.get(
  '/equipment',
  optionalAuth,
  [
    query('categoryId').optional().isMongoId(),
    query('status').optional().isIn(['available', 'low_stock', 'out_of_stock', 'maintenance', 'retired', 'under_repair', 'decommissioned']),
    query('location').optional().isString().trim().isLength({ max: 255 }),
    query('condition').optional().isIn(['new', 'good', 'needs_repair', 'damaged', 'decommissioned']),
    query('safetyTag').optional().isIn(['none', 'lithium', 'high_voltage', 'chemical']),
    query('q').optional().isString().trim().isLength({ max: 100 }),
    query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
    query('skip').optional().isInt({ min: 0 }).toInt(),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    const { categoryId, status, location, condition, safetyTag, q, limit = 20, skip = 0 } = req.query;
    const isAdminViewer = canViewAdminInventory(req.user);

    const filter = {};
    if (categoryId) filter.categoryId = categoryId;
    if (status === 'under_repair') {
      filter.status = 'maintenance';
    } else if (status === 'decommissioned') {
      filter.$or = [{ status: 'retired' }, { condition: 'decommissioned' }];
    } else if (status) {
      filter.status = status;
    }
    if (location) filter.location = location;
    if (condition) filter.condition = condition;
    if (safetyTag && safetyTag !== 'none') {
      filter.$or = [{ safetyTag }, { safetyTags: safetyTag }];
    }
    if (q) filter.name = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };

    if (!isAdminViewer) {
      filter.condition = { $ne: 'decommissioned' };
      if (!filter.status) {
        filter.status = { $ne: 'retired' };
      }
    }

    let equipmentQuery = Equipment.find(filter).limit(limit).skip(skip).sort({ createdAt: -1 });
    if (typeof equipmentQuery.select === 'function') equipmentQuery = equipmentQuery.select('-checkouts');
    if (typeof equipmentQuery.lean === 'function') equipmentQuery = equipmentQuery.lean();

    const [rawItems, total] = await Promise.all([
      equipmentQuery,
      Equipment.countDocuments(filter),
    ]);

    const items = isAdminViewer ? rawItems : rawItems.map(sanitizeEquipmentForMember);

    let counts;
    if (isAdminViewer && typeof Equipment.countDocuments === 'function') {
      const [lowStockCount, underRepairCount, decommissionedCount] = await Promise.all([
        Equipment.countDocuments({ status: 'low_stock' }),
        Equipment.countDocuments({ status: 'maintenance' }),
        Equipment.countDocuments({ $or: [{ status: 'retired' }, { condition: 'decommissioned' }] }),
      ]);
      counts = { lowStockCount, underRepairCount, decommissionedCount };
    }

    res.json({
      success: true,
      data: {
        items,
        ...(counts ? { counts } : {}),
        pagination: { total, limit, skip, hasMore: total > skip + items.length },
      },
    });
  })
);

// Equipment get by id
router.get(
  '/equipment/:id',
  optionalAuth,
  [param('id').isMongoId()],
  asyncHandler(async (req, res, next) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return next(validationErrorHandler(errors));
    return next();
  }),
  asyncHandler(async (req, res) => {
    const eq = await Equipment.findById(req.params.id);
    if (!eq) throw notFoundErrorHandler('Equipment');
    const isAdminViewer = canViewAdminInventory(req.user);
    if (!isAdminViewer && (eq.condition === 'decommissioned' || eq.status === 'retired')) {
      throw notFoundErrorHandler('Equipment');
    }
    res.json({ success: true, data: { item: isAdminViewer ? eq : sanitizeEquipmentForMember(eq) } });
  })
);

// Component management is handled through the admin dashboard (Inventory Manager or full admin only).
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
    if (!canEditInventory(req.user)) {
      throw authorizationErrorHandler('Access denied. Only Inventory Manager or full admin can create inventory records.');
    }
    if (!(await EquipmentCategory.exists({ _id: req.body.categoryId }))) throw notFoundErrorHandler('Category');
    const payload = normalizeEquipmentPayload(pickEquipmentFields(req.body));
    if (payload.condition === 'decommissioned' || payload.status === 'retired') {
      return res.status(400).json({
        success: false,
        message: 'Decommissioning requires dual approval from Inventory Manager and Finance Manager.',
      });
    }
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
    if (!canEditInventory(req.user)) {
      throw authorizationErrorHandler('Access denied. Only Inventory Manager or full admin can edit inventory records.');
    }
    const changes = normalizeEquipmentPayload(pickEquipmentFields(req.body));
    if (!Object.keys(changes).length) return res.status(400).json({ success: false, message: 'At least one equipment field is required' });
    if (changes.condition === 'decommissioned' || changes.status === 'retired') {
      return res.status(400).json({
        success: false,
        message: 'Direct decommissioning is not allowed. Submit a dual-approval decommission request.',
      });
    }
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
    if (!canEditInventory(req.user)) {
      throw authorizationErrorHandler('Access denied. Only Inventory Manager or full admin can delete inventory records.');
    }
    const deleted = await Equipment.findByIdAndDelete(req.params.id);
    if (!deleted) throw notFoundErrorHandler('Equipment');
    res.json({ success: true, message: 'Equipment deleted' });
  })
);

const canManageOtherCheckouts = (user) => {
  if (!user) return false;
  const userPermissions = user.permissions || [];
  return (
    hasFullAdminAccess(user) ||
    userPermissions.includes('manage:inventory') ||
    hasSubrole(user, 'inventory_manager')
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
    body('returnCondition').optional().isIn(['new', 'good', 'needs_repair', 'damaged']),
    body('quantity').optional().custom(isPositiveInteger).toInt(), // Allow partial returns
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    // Members cannot mark their own items as returned; only Inventory Manager or full admin can process returns.
    if (!canManageOtherCheckouts(req.user)) {
      throw authorizationErrorHandler('Access denied. Only Inventory Manager or full admin can mark items as returned.');
    }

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
    const returnCondition = req.body.returnCondition || 'good';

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
                'checkouts.$.returnCondition': returnCondition,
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
            'checkouts.$.returnCondition': returnCondition,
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

    if ((returnCondition === 'damaged' || returnCondition === 'needs_repair') && typeof Equipment.updateOne === 'function') {
      const conditionUpdate = { condition: returnCondition };
      if (returnCondition === 'needs_repair') {
        conditionUpdate.status = 'maintenance';
      }
      await Equipment.updateOne({ _id: req.params.id }, { $set: conditionUpdate });
      updatedEquipment.condition = returnCondition;
      if (conditionUpdate.status) updatedEquipment.status = conditionUpdate.status;
    }

    res.json({
      success: true,
      message: 'Equipment returned successfully',
      data: {
        checkout: {
          id: targetCheckoutId,
          returnedQuantity: returnQuantity,
          actualReturnDate,
          returnCondition,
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
    query('status').optional().isIn(['requested', 'approved', 'rejected', 'checked_out', 'returned', 'overdue', 'lost', 'project_use']),
    query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
    query('skip').optional().isInt({ min: 0 }).toInt(),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const { equipmentId, userId, projectId, status, limit = 20, skip = 0 } = req.query;
    const canManageAll = canManageOtherCheckouts(req.user);
    if (!canManageAll && userId && String(userId) !== String(req.user.id)) {
      throw authorizationErrorHandler('Access denied. You can only view your own checkouts.');
    }
    const effectiveUserId = canManageAll ? userId : req.user.id;
    const data = await queryCheckouts({ equipmentId, userId: effectiveUserId, projectId, status, limit, skip });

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
    query('status').optional().isIn(['requested', 'approved', 'rejected', 'checked_out', 'returned', 'overdue', 'lost', 'project_use']),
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

    const canManageAll = canManageOtherCheckouts(req.user);
    let checkouts = equipment.checkouts.map(c => c.toObject());
    if (!canManageAll) {
      checkouts = checkouts.filter(c => String(c.userId) === String(req.user.id));
    }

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

    const canManageAll = canManageOtherCheckouts(req.user);
    const activeCheckouts = equipment.checkouts
      .filter(c => ['checked_out', 'overdue', 'project_use'].includes(c.status))
      .filter(c => canManageAll || String(c.userId) === String(req.user.id))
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

// POST /api/inventory/equipment/:id/request - Member requests an item (creates pending request, does NOT change stock)
router.post(
  '/equipment/:id/request',
  verifyToken,
  requireTeamMember,
  [
    param('id').isMongoId().withMessage('Invalid equipment ID'),
    body('quantity').custom(isPositiveInteger).toInt(),
    body('expectedReturnDate').isISO8601().toDate().withMessage('Expected return date is required'),
    body('projectId').optional({ nullable: true, checkFalsy: true }).isMongoId(),
    body('reason').isString().trim().isLength({ min: 3, max: 1000 }).withMessage('Reason is required'),
    body('safetyAcknowledged').optional().isBoolean().toBoolean(),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const equipment = await Equipment.findById(req.params.id);
    if (!equipment) throw notFoundErrorHandler('Equipment');
    if (equipment.condition === 'decommissioned' || equipment.status === 'retired') {
      return res.status(400).json({ success: false, message: 'Decommissioned equipment cannot be requested' });
    }

    const expectedReturnDate = new Date(req.body.expectedReturnDate);
    if (Number.isNaN(expectedReturnDate.getTime()) || expectedReturnDate <= new Date()) {
      return res.status(400).json({ success: false, message: 'Expected return date must be in the future' });
    }

    const activeSafetyTags = Array.isArray(equipment.safetyTags) && equipment.safetyTags.length
      ? equipment.safetyTags
      : equipment.safetyTag && equipment.safetyTag !== 'none'
        ? [equipment.safetyTag]
        : [];
    if (activeSafetyTags.length > 0 && req.body.safetyAcknowledged !== true) {
      return res.status(400).json({
        success: false,
        message: 'Safety rules acknowledgement is required for safety-tagged equipment',
        data: { safetyTags: activeSafetyTags },
      });
    }

    const User = require('../models/User');
    const requester = await User.findById(req.user.id).select('firstName lastName email');
    if (!requester) throw notFoundErrorHandler('User');

    let projectName = null;
    if (req.body.projectId) {
      const Project = require('../models/Project');
      const project = await Project.findById(req.body.projectId).select('title');
      if (!project) throw notFoundErrorHandler('Project');
      projectName = project.title;
    }

    const checkoutId = new mongoose.Types.ObjectId();
    const requestEntry = {
      _id: checkoutId,
      userId: req.user.id,
      quantity: Number(req.body.quantity),
      checkoutDate: new Date(),
      expectedReturnDate,
      checkoutNotes: req.body.reason,
      status: 'requested',
      projectId: req.body.projectId || undefined,
      projectName,
      userNameSnapshot: `${requester.firstName || ''} ${requester.lastName || ''}`.trim() || requester.email,
      safetyAcknowledged: activeSafetyTags.length > 0 ? true : Boolean(req.body.safetyAcknowledged),
      safetyAcknowledgedAt: activeSafetyTags.length > 0 ? new Date() : undefined,
    };

    const updatedEquipment = await Equipment.findByIdAndUpdate(
      req.params.id,
      { $push: { checkouts: requestEntry } },
      { new: true, runValidators: true }
    );

    res.status(201).json({
      success: true,
      message: 'Checkout request submitted for Inventory Manager approval',
      data: {
        checkout: { ...requestEntry, id: checkoutId },
        equipment: {
          id: updatedEquipment._id,
          name: updatedEquipment.name,
          currentQuantity: updatedEquipment.currentQuantity,
        },
      },
    });
  })
);

// POST /api/inventory/checkouts/:checkoutId/approve - Inventory Manager / full admin approves pending request
router.post(
  '/checkouts/:checkoutId/approve',
  verifyToken,
  requireTeamMember,
  [param('checkoutId').isMongoId()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    if (!canManageOtherCheckouts(req.user)) {
      throw authorizationErrorHandler('Access denied. Only Inventory Manager or full admin can approve checkout requests.');
    }

    const checkoutObjectId = toObjectId(req.params.checkoutId);
    const updated = await Equipment.findOneAndUpdate(
      { checkouts: { $elemMatch: { _id: checkoutObjectId, status: 'requested' } } },
      {
        $set: {
          'checkouts.$.status': 'approved',
          'checkouts.$.approvedBy': req.user.id,
          'checkouts.$.approvedAt': new Date(),
        },
      },
      { new: true }
    );
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Pending checkout request not found' });
    }
    const checkout = (updated.checkouts || []).find((c) => String(c._id) === String(checkoutObjectId));
    res.json({ success: true, message: 'Checkout request approved', data: { checkout } });
  })
);

// POST /api/inventory/checkouts/:checkoutId/reject - Inventory Manager / full admin rejects pending request
router.post(
  '/checkouts/:checkoutId/reject',
  verifyToken,
  requireTeamMember,
  [
    param('checkoutId').isMongoId(),
    body('reason').optional().isString().trim().isLength({ max: 500 }),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    if (!canManageOtherCheckouts(req.user)) {
      throw authorizationErrorHandler('Access denied. Only Inventory Manager or full admin can reject checkout requests.');
    }

    const checkoutObjectId = toObjectId(req.params.checkoutId);
    const updated = await Equipment.findOneAndUpdate(
      { checkouts: { $elemMatch: { _id: checkoutObjectId, status: 'requested' } } },
      {
        $set: {
          'checkouts.$.status': 'rejected',
          'checkouts.$.rejectedBy': req.user.id,
          'checkouts.$.rejectedAt': new Date(),
          'checkouts.$.rejectionReason': req.body.reason || 'Rejected by Inventory Manager',
        },
      },
      { new: true }
    );
    if (!updated) {
      return res.status(404).json({ success: false, message: 'Pending checkout request not found' });
    }
    const checkout = (updated.checkouts || []).find((c) => String(c._id) === String(checkoutObjectId));
    res.json({ success: true, message: 'Checkout request rejected', data: { checkout } });
  })
);

// POST /api/inventory/checkouts/:checkoutId/issue - Issue approved checkout & decrement stock atomically
router.post(
  '/checkouts/:checkoutId/issue',
  verifyToken,
  requireTeamMember,
  [
    param('checkoutId').isMongoId(),
    body('expectedReturnDate').optional().isISO8601().toDate(),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    if (!canManageOtherCheckouts(req.user)) {
      throw authorizationErrorHandler('Access denied. Only Inventory Manager or full admin can issue equipment.');
    }

    const checkoutObjectId = toObjectId(req.params.checkoutId);
    const equipment = await Equipment.findOne({ 'checkouts._id': checkoutObjectId });
    if (!equipment) throw notFoundErrorHandler('Checkout');
    const checkout = (equipment.checkouts || []).find((c) => String(c._id) === String(checkoutObjectId));
    if (!checkout) throw notFoundErrorHandler('Checkout');
    if (checkout.status !== 'approved') {
      return res.status(400).json({ success: false, message: 'Checkout must be approved before issuing' });
    }

    const effectiveDueDate = req.body.expectedReturnDate || checkout.expectedReturnDate;
    if (!effectiveDueDate) {
      return res.status(400).json({ success: false, message: 'Expected return date is mandatory when issuing equipment' });
    }

    const issuedStatus = 'checked_out';
    const updatedEquipment = await Equipment.findOneAndUpdate(
      {
        _id: equipment._id,
        currentQuantity: { $gte: checkout.quantity },
        checkouts: { $elemMatch: { _id: checkoutObjectId, status: 'approved' } },
      },
      {
        $inc: { currentQuantity: -checkout.quantity },
        $set: {
          'checkouts.$.status': issuedStatus,
          'checkouts.$.checkoutDate': new Date(),
          'checkouts.$.expectedReturnDate': effectiveDueDate,
          'checkouts.$.checkedOutBy': req.user.id,
        },
      },
      { new: true, runValidators: true }
    );

    if (!updatedEquipment) {
      return res.status(400).json({
        success: false,
        message: 'Insufficient stock or checkout already processed',
        data: { available: equipment.currentQuantity, requested: checkout.quantity },
      });
    }

    await syncEquipmentStatus(updatedEquipment);
    const issuedCheckout = (updatedEquipment.checkouts || []).find((c) => String(c._id) === String(checkoutObjectId));

    res.json({
      success: true,
      message: 'Equipment issued successfully',
      data: {
        checkout: issuedCheckout,
        equipment: {
          id: updatedEquipment._id,
          name: updatedEquipment.name,
          currentQuantity: updatedEquipment.currentQuantity,
        },
      },
    });
  })
);

// POST /api/inventory/checkouts/:checkoutId/extension - Member requests due-date extension
router.post(
  '/checkouts/:checkoutId/extension',
  verifyToken,
  requireTeamMember,
  [
    param('checkoutId').isMongoId(),
    body('requestedDueDate').isISO8601().toDate(),
    body('reason').isString().trim().isLength({ min: 3, max: 500 }),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const checkoutObjectId = toObjectId(req.params.checkoutId);
    const equipment = await Equipment.findOne({ 'checkouts._id': checkoutObjectId });
    if (!equipment) throw notFoundErrorHandler('Checkout');
    const checkout = (equipment.checkouts || []).find((c) => String(c._id) === String(checkoutObjectId));
    if (!checkout) throw notFoundErrorHandler('Checkout');

    if (String(checkout.userId) !== String(req.user.id) && !canManageOtherCheckouts(req.user)) {
      throw authorizationErrorHandler('Access denied. You can only request extensions for your own checkouts.');
    }
    if (!['checked_out', 'overdue', 'project_use'].includes(checkout.status)) {
      return res.status(400).json({ success: false, message: 'Extension can only be requested for active checkouts' });
    }

    const requestedDueDate = new Date(req.body.requestedDueDate);
    if (checkout.expectedReturnDate && requestedDueDate <= new Date(checkout.expectedReturnDate)) {
      return res.status(400).json({ success: false, message: 'Requested due date must be after the current due date' });
    }

    const updated = await Equipment.findOneAndUpdate(
      { 'checkouts._id': checkoutObjectId },
      {
        $set: {
          'checkouts.$.extensionRequest': {
            requestedDueDate,
            reason: req.body.reason,
            status: 'pending',
            requestedAt: new Date(),
          },
        },
      },
      { new: true }
    );
    const updatedCheckout = (updated.checkouts || []).find((c) => String(c._id) === String(checkoutObjectId));
    res.json({ success: true, message: 'Extension request submitted', data: { checkout: updatedCheckout } });
  })
);

// POST /api/inventory/checkouts/:checkoutId/extension/review - Inventory Manager approves/rejects extension
router.post(
  '/checkouts/:checkoutId/extension/review',
  verifyToken,
  requireTeamMember,
  [
    param('checkoutId').isMongoId(),
    body('decision').isIn(['approved', 'rejected']),
    body('reviewNotes').optional().isString().trim().isLength({ max: 500 }),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    if (!canManageOtherCheckouts(req.user)) {
      throw authorizationErrorHandler('Access denied. Only Inventory Manager or full admin can review extension requests.');
    }

    const checkoutObjectId = toObjectId(req.params.checkoutId);
    const equipment = await Equipment.findOne({ 'checkouts._id': checkoutObjectId });
    if (!equipment) throw notFoundErrorHandler('Checkout');
    const checkout = (equipment.checkouts || []).find((c) => String(c._id) === String(checkoutObjectId));
    if (!checkout || checkout.extensionRequest?.status !== 'pending') {
      return res.status(400).json({ success: false, message: 'No pending extension request found' });
    }

    const setFields = {
      'checkouts.$.extensionRequest.status': req.body.decision,
      'checkouts.$.extensionRequest.reviewedBy': req.user.id,
      'checkouts.$.extensionRequest.reviewedAt': new Date(),
      'checkouts.$.extensionRequest.reviewNotes': req.body.reviewNotes || '',
    };
    if (req.body.decision === 'approved' && checkout.extensionRequest?.requestedDueDate) {
      setFields['checkouts.$.expectedReturnDate'] = checkout.extensionRequest.requestedDueDate;
      if (checkout.status === 'overdue' && new Date(checkout.extensionRequest.requestedDueDate) > new Date()) {
        setFields['checkouts.$.status'] = 'checked_out';
      }
    }

    const updated = await Equipment.findOneAndUpdate(
      { 'checkouts._id': checkoutObjectId },
      { $set: setFields },
      { new: true }
    );
    const updatedCheckout = (updated.checkouts || []).find((c) => String(c._id) === String(checkoutObjectId));
    res.json({ success: true, message: `Extension ${req.body.decision}`, data: { checkout: updatedCheckout } });
  })
);

// POST /api/inventory/checkouts/:checkoutId/damage-loss - Report damaged or lost item & notify Inventory Manager same day
router.post(
  '/checkouts/:checkoutId/damage-loss',
  verifyToken,
  requireTeamMember,
  [
    param('checkoutId').isMongoId(),
    body('type').isIn(['damaged', 'lost']),
    body('reason').isString().trim().isLength({ min: 3, max: 1000 }),
    body('incidentDate').isISO8601().toDate(),
    body('recoveryAction').optional().isString().trim().isLength({ max: 500 }),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const checkoutObjectId = toObjectId(req.params.checkoutId);
    const equipment = await Equipment.findOne({ 'checkouts._id': checkoutObjectId });
    if (!equipment) throw notFoundErrorHandler('Checkout');
    const checkout = (equipment.checkouts || []).find((c) => String(c._id) === String(checkoutObjectId));
    if (!checkout) throw notFoundErrorHandler('Checkout');

    if (String(checkout.userId) !== String(req.user.id) && !canManageOtherCheckouts(req.user)) {
      throw authorizationErrorHandler('Access denied. You can only report damage or loss for your own checkouts.');
    }

    const reportType = req.body.type;
    const incidentDate = new Date(req.body.incidentDate);
    const reportPayload = {
      type: reportType,
      reason: req.body.reason,
      incidentDate,
      reportedAt: new Date(),
      recoveryAction: req.body.recoveryAction || 'Pending review',
      reportedBy: req.user.id,
    };

    const setFields = { 'checkouts.$.damageLossReport': reportPayload };
    if (reportType === 'lost') {
      setFields['checkouts.$.status'] = 'lost';
    } else if (reportType === 'damaged') {
      setFields.condition = 'damaged';
    }

    const updated = await Equipment.findOneAndUpdate(
      { 'checkouts._id': checkoutObjectId },
      { $set: setFields },
      { new: true }
    );

    // Same-day notification to Inventory Managers
    try {
      const User = require('../models/User');
      const managers = await User.find({
        role: 'team_member',
        subroles: { $in: ['inventory_manager', 'inventory_management'] },
        isActive: true,
      }).select('_id email');
      const managerIds = managers.map((m) => m._id);
      const managerEmails = managers.map((m) => m.email).filter(Boolean);
      const memberName = checkout.userNameSnapshot || req.user.email || 'Member';

      if (managerIds.length > 0) {
        await Promise.all(
          managerIds.map((uid) =>
            NotificationService.createAndSendNotification({
              userId: uid,
              title: `${reportType === 'lost' ? 'Lost' : 'Damaged'} Item Report: ${equipment.name}`,
              message: `${memberName} reported ${equipment.name} as ${reportType}: ${req.body.reason}`,
              type: 'inventory_alert',
              priority: 'high',
              category: 'warning',
              relatedEntity: { type: 'inventory', id: equipment._id, title: equipment.name },
            })
          )
        );
      }
      if (managerEmails.length > 0) {
        await sendDamageLossNotificationEmail({
          toEmails: managerEmails,
          equipmentName: equipment.name,
          reportType,
          memberName,
          reason: req.body.reason,
          incidentDate,
        });
      }
    } catch (notifyErr) {
      logger.warn('Failed to notify Inventory Manager of damage/loss report', { error: notifyErr.message });
    }

    const updatedCheckout = (updated.checkouts || []).find((c) => String(c._id) === String(checkoutObjectId));
    res.json({ success: true, message: 'Damage/loss report recorded and Inventory Manager notified', data: { checkout: updatedCheckout } });
  })
);

// PATCH /api/inventory/checkouts/:checkoutId/recovery - Inventory Manager updates recovery action
router.patch(
  '/checkouts/:checkoutId/recovery',
  verifyToken,
  requireTeamMember,
  [param('checkoutId').isMongoId(), body('recoveryAction').isString().trim().isLength({ min: 2, max: 500 })],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    if (!canManageOtherCheckouts(req.user)) {
      throw authorizationErrorHandler('Access denied. Only Inventory Manager or full admin can update recovery actions.');
    }
    const checkoutObjectId = toObjectId(req.params.checkoutId);
    const updated = await Equipment.findOneAndUpdate(
      { 'checkouts._id': checkoutObjectId },
      { $set: { 'checkouts.$.damageLossReport.recoveryAction': req.body.recoveryAction } },
      { new: true }
    );
    if (!updated) throw notFoundErrorHandler('Checkout');
    const checkout = (updated.checkouts || []).find((c) => String(c._id) === String(checkoutObjectId));
    res.json({ success: true, message: 'Recovery action updated', data: { checkout } });
  })
);

// GET /api/inventory/damaged-lost - Admin / Inventory Manager damaged & lost log
router.get(
  '/damaged-lost',
  verifyToken,
  requireAdminPageAccess('inventory'),
  asyncHandler(async (_req, res) => {
    const equipmentDocs = await Equipment.find({
      $or: [
        { 'checkouts.damageLossReport.type': { $in: ['damaged', 'lost'] } },
        { 'checkouts.status': 'lost' },
        { 'checkouts.returnCondition': 'damaged' },
      ],
    }).select('name location checkouts');

    const records = [];
    for (const eq of equipmentDocs) {
      for (const c of eq.checkouts || []) {
        const hasReport = Boolean(c.damageLossReport?.type);
        if (hasReport || c.status === 'lost' || c.returnCondition === 'damaged') {
          records.push({
            checkoutId: c._id,
            equipmentId: eq._id,
            itemName: eq.name,
            location: eq.location,
            memberId: c.userId,
            memberName: c.userNameSnapshot || 'Unknown',
            type: c.damageLossReport?.type || (c.status === 'lost' ? 'lost' : 'damaged'),
            date: c.damageLossReport?.incidentDate || c.actualReturnDate || c.checkoutDate,
            cause: c.damageLossReport?.reason || c.returnNotes || 'Reported on return',
            recoveryAction: c.damageLossReport?.recoveryAction || 'Pending review',
          });
        }
      }
    }
    records.sort((a, b) => new Date(b.date) - new Date(a.date));
    res.json({ success: true, data: { items: records } });
  })
);

// GET /api/inventory/checkouts/overdue - Admin overdue view with daysLate
router.get(
  '/checkouts/overdue',
  verifyToken,
  requireAdminPageAccess('inventory'),
  asyncHandler(async (_req, res) => {
    const now = new Date();
    const docs = await Equipment.find({
      checkouts: {
        $elemMatch: {
          status: { $in: ['checked_out', 'overdue', 'project_use'] },
          expectedReturnDate: { $lt: now },
        },
      },
    }).select('name checkouts');

    const items = [];
    for (const eq of docs) {
      for (const c of eq.checkouts || []) {
        if (['checked_out', 'overdue', 'project_use'].includes(c.status) && c.expectedReturnDate && new Date(c.expectedReturnDate) < now) {
          const daysLate = Math.max(1, Math.floor((now.getTime() - new Date(c.expectedReturnDate).getTime()) / (24 * 60 * 60 * 1000)));
          items.push({
            checkoutId: c._id,
            equipmentId: eq._id,
            equipmentName: eq.name,
            userId: c.userId,
            userName: c.userNameSnapshot,
            quantity: c.quantity,
            checkoutDate: c.checkoutDate,
            expectedReturnDate: c.expectedReturnDate,
            status: c.status,
            daysLate,
            overdueReminderSentAt: c.overdueReminderSentAt || null,
            overdueReminderCount: c.overdueReminderCount || 0,
          });
        }
      }
    }
    items.sort((a, b) => b.daysLate - a.daysLate);
    res.json({ success: true, data: { items } });
  })
);

// POST /api/inventory/checkouts/:checkoutId/remind - One-click overdue reminder (deduplicated within 24h)
router.post(
  '/checkouts/:checkoutId/remind',
  verifyToken,
  requireAdminPageAccess('inventory'),
  [param('checkoutId').isMongoId()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    if (!canManageOtherCheckouts(req.user)) {
      throw authorizationErrorHandler('Access denied. Only Inventory Manager or full admin can send overdue reminders.');
    }

    const checkoutObjectId = toObjectId(req.params.checkoutId);
    const equipment = await Equipment.findOne({ 'checkouts._id': checkoutObjectId });
    if (!equipment) throw notFoundErrorHandler('Checkout');
    const checkout = (equipment.checkouts || []).find((c) => String(c._id) === String(checkoutObjectId));
    if (!checkout) throw notFoundErrorHandler('Checkout');

    const now = new Date();
    if (checkout.overdueReminderSentAt && now.getTime() - new Date(checkout.overdueReminderSentAt).getTime() < 24 * 60 * 60 * 1000) {
      return res.json({
        success: true,
        message: 'Reminder already sent within the last 24 hours',
        data: { skipped: true, overdueReminderSentAt: checkout.overdueReminderSentAt },
      });
    }

    const User = require('../models/User');
    const member = await User.findById(checkout.userId).select('email firstName lastName');
    const daysLate = checkout.expectedReturnDate
      ? Math.max(1, Math.floor((now.getTime() - new Date(checkout.expectedReturnDate).getTime()) / (24 * 60 * 60 * 1000)))
      : 1;

    await sendOverdueCheckoutReminderEmail({
      userEmail: member?.email,
      userName: checkout.userNameSnapshot || `${member?.firstName || ''} ${member?.lastName || ''}`.trim(),
      equipmentName: equipment.name,
      quantity: checkout.quantity,
      expectedReturnDate: checkout.expectedReturnDate,
      daysLate,
    });

    await Equipment.updateOne(
      { 'checkouts._id': checkoutObjectId },
      {
        $set: { 'checkouts.$.overdueReminderSentAt': now, 'checkouts.$.status': 'overdue' },
        $inc: { 'checkouts.$.overdueReminderCount': 1 },
      }
    );

    res.json({ success: true, message: 'Overdue reminder sent', data: { skipped: false, overdueReminderSentAt: now } });
  })
);

// POST /api/inventory/checkouts/send-overdue-reminders - Automated 3-day overdue reminder sweep (deduplicated)
router.post(
  '/checkouts/send-overdue-reminders',
  verifyToken,
  requireAdminPageAccess('inventory'),
  asyncHandler(async (req, res) => {
    if (!canManageOtherCheckouts(req.user)) {
      throw authorizationErrorHandler('Access denied.');
    }
    const now = new Date();
    const threeDaysAgo = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
    const docs = await Equipment.find({
      checkouts: {
        $elemMatch: {
          status: { $in: ['checked_out', 'overdue', 'project_use'] },
          expectedReturnDate: { $lte: threeDaysAgo },
          overdueReminderSentAt: { $exists: false },
        },
      },
    });

    const User = require('../models/User');
    let sentCount = 0;
    for (const eq of docs) {
      for (const c of eq.checkouts || []) {
        if (
          ['checked_out', 'overdue', 'project_use'].includes(c.status) &&
          c.expectedReturnDate &&
          new Date(c.expectedReturnDate) <= threeDaysAgo &&
          !c.overdueReminderSentAt
        ) {
          const member = await User.findById(c.userId).select('email firstName lastName');
          const daysLate = Math.max(3, Math.floor((now.getTime() - new Date(c.expectedReturnDate).getTime()) / (24 * 60 * 60 * 1000)));
          await sendOverdueCheckoutReminderEmail({
            userEmail: member?.email,
            userName: c.userNameSnapshot || `${member?.firstName || ''} ${member?.lastName || ''}`.trim(),
            equipmentName: eq.name,
            quantity: c.quantity,
            expectedReturnDate: c.expectedReturnDate,
            daysLate,
          });
          await Equipment.updateOne(
            { 'checkouts._id': c._id },
            {
              $set: { 'checkouts.$.overdueReminderSentAt': now, 'checkouts.$.status': 'overdue' },
              $inc: { 'checkouts.$.overdueReminderCount': 1 },
            }
          );
          sentCount += 1;
        }
      }
    }

    res.json({ success: true, message: `Sent ${sentCount} overdue reminder(s)`, data: { sentCount } });
  })
);

// Monthly Audits
router.get(
  '/audits',
  verifyToken,
  requireAdminPageAccess('inventory'),
  asyncHandler(async (_req, res) => {
    const items = await InventoryAudit.find({}).sort({ auditMonth: -1, createdAt: -1 }).limit(50);
    res.json({ success: true, data: { items } });
  })
);

router.post(
  '/audits',
  verifyToken,
  requireAdminPageAccess('inventory'),
  [
    body('auditMonth').matches(/^\d{4}-\d{2}$/),
    body('witnessName').isString().trim().isLength({ min: 2, max: 120 }),
    body('items').isArray({ min: 1 }),
    body('items.*.equipmentId').isMongoId(),
    body('items.*.countedQuantity').isInt({ min: 0 }).toInt(),
    body('notes').optional().isString().trim().isLength({ max: 2000 }),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    if (!canManageOtherCheckouts(req.user)) {
      throw authorizationErrorHandler('Access denied. Only Inventory Manager or full admin can record inventory audits.');
    }

    const eqIds = req.body.items.map((i) => i.equipmentId);
    const equipmentDocs = await Equipment.find({ _id: { $in: eqIds } }).select('name currentQuantity');
    const eqMap = new Map(equipmentDocs.map((d) => [String(d._id), d]));

    let totalExpected = 0;
    let totalCounted = 0;
    let totalAbsVariance = 0;
    const auditItems = [];

    for (const row of req.body.items) {
      const eq = eqMap.get(String(row.equipmentId));
      if (!eq) throw notFoundErrorHandler('Equipment');
      const expected = Number(eq.currentQuantity || 0);
      const counted = Number(row.countedQuantity || 0);
      const variance = counted - expected;
      const variancePercent = expected > 0
        ? Math.round((Math.abs(variance) / expected) * 10000) / 100
        : (counted === 0 ? 0 : 100);

      totalExpected += expected;
      totalCounted += counted;
      totalAbsVariance += Math.abs(variance);
      auditItems.push({
        equipmentId: eq._id,
        itemName: eq.name,
        expectedQuantity: expected,
        countedQuantity: counted,
        variance,
        variancePercent,
        notes: row.notes || '',
      });
    }

    const overallVariancePercent = totalExpected > 0
      ? Math.round((totalAbsVariance / totalExpected) * 10000) / 100
      : (totalCounted === 0 ? 0 : 100);
    const withinTarget = overallVariancePercent <= 3;

    const audit = await InventoryAudit.create({
      auditMonth: req.body.auditMonth,
      witnessName: req.body.witnessName,
      auditedBy: req.user.id,
      auditedByName: req.user.email || 'Admin',
      items: auditItems,
      totalExpected,
      totalCounted,
      overallVariancePercent,
      targetVariancePercent: 3,
      withinTarget,
      notes: req.body.notes || '',
    });

    res.status(201).json({ success: true, message: 'Monthly audit recorded', data: { audit } });
  })
);

// Dual-Approval Decommission Workflow (Inventory Manager + Finance Manager)
router.get(
  '/decommission-requests',
  verifyToken,
  requireAdminPageAccess('inventory'),
  asyncHandler(async (_req, res) => {
    const items = await DecommissionRequest.find({}).sort({ createdAt: -1 }).limit(100);
    res.json({ success: true, data: { items } });
  })
);

router.post(
  '/equipment/:id/decommission-request',
  verifyToken,
  requireAdminPageAccess('inventory'),
  [param('id').isMongoId(), body('reason').isString().trim().isLength({ min: 3, max: 1000 })],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    if (!canManageOtherCheckouts(req.user)) {
      throw authorizationErrorHandler('Access denied. Only Inventory Manager or full admin can initiate decommission requests.');
    }

    const equipment = await Equipment.findById(req.params.id).select('name condition status');
    if (!equipment) throw notFoundErrorHandler('Equipment');
    if (equipment.condition === 'decommissioned' || equipment.status === 'retired') {
      return res.status(400).json({ success: false, message: 'Equipment is already decommissioned' });
    }

    const existingPending = await DecommissionRequest.findOne({ equipmentId: equipment._id, status: 'pending' });
    if (existingPending) {
      return res.status(409).json({ success: false, message: 'A pending decommission request already exists for this item' });
    }

    const isInvMgr = hasSubrole(req.user, 'inventory_manager');
    const created = await DecommissionRequest.create({
      equipmentId: equipment._id,
      itemName: equipment.name,
      reason: req.body.reason,
      requestedBy: req.user.id,
      requestedByName: req.user.email || 'Admin',
      inventoryManagerApproval: isInvMgr
        ? { approved: true, approvedBy: req.user.id, approvedByName: req.user.email || '', approvedAt: new Date(), notes: 'Initiated by Inventory Manager' }
        : { approved: false },
      financeManagerApproval: { approved: false },
      status: 'pending',
    });

    res.status(201).json({ success: true, message: 'Decommission request created (requires Inventory Manager and Finance Manager approval)', data: { request: created } });
  })
);

router.post(
  '/decommission-requests/:id/approve',
  verifyToken,
  requireAdminPageAccess('inventory'),
  [param('id').isMongoId(), body('notes').optional().isString().trim().isLength({ max: 500 })],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const isInvMgr = hasSubrole(req.user, 'inventory_manager');
    const isFinMgr = hasSubrole(req.user, 'finance_manager');
    const isFullAdmin = hasFullAdminAccess(req.user);

    if (!isInvMgr && !isFinMgr && !isFullAdmin) {
      throw authorizationErrorHandler('Access denied. Only Inventory Manager, Finance Manager, or full admin can approve decommission requests.');
    }

    const decomm = await DecommissionRequest.findById(req.params.id);
    if (!decomm) throw notFoundErrorHandler('DecommissionRequest');
    if (decomm.status !== 'pending') {
      return res.status(400).json({ success: false, message: 'Decommission request is already finalized' });
    }

    const slot = {
      approved: true,
      approvedBy: req.user.id,
      approvedByName: req.user.email || 'Admin',
      approvedAt: new Date(),
      notes: req.body.notes || '',
    };

    if (isInvMgr) {
      decomm.inventoryManagerApproval = slot;
    } else if (isFinMgr) {
      decomm.financeManagerApproval = slot;
    } else if (isFullAdmin) {
      if (!decomm.inventoryManagerApproval?.approved) {
        decomm.inventoryManagerApproval = slot;
      } else {
        decomm.financeManagerApproval = slot;
      }
    }

    const bothApproved = Boolean(decomm.inventoryManagerApproval?.approved && decomm.financeManagerApproval?.approved);
    if (bothApproved) {
      decomm.status = 'approved';
      decomm.completedAt = new Date();
      await Equipment.findByIdAndUpdate(decomm.equipmentId, {
        $set: { condition: 'decommissioned', status: 'retired' },
      });
    }

    await decomm.save();
    res.json({
      success: true,
      message: bothApproved ? 'Decommission approved and equipment marked decommissioned' : 'Approval recorded; awaiting second manager approval',
      data: { request: decomm },
    });
  })
);

router.post(
  '/decommission-requests/:id/reject',
  verifyToken,
  requireAdminPageAccess('inventory'),
  [param('id').isMongoId(), body('reason').optional().isString().trim().isLength({ max: 500 })],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);
    if (!hasSubrole(req.user, 'inventory_manager') && !hasSubrole(req.user, 'finance_manager') && !hasFullAdminAccess(req.user)) {
      throw authorizationErrorHandler('Access denied.');
    }
    const decomm = await DecommissionRequest.findById(req.params.id);
    if (!decomm) throw notFoundErrorHandler('DecommissionRequest');
    if (decomm.status !== 'pending') {
      return res.status(400).json({ success: false, message: 'Decommission request is already finalized' });
    }
    decomm.status = 'rejected';
    decomm.rejectedBy = req.user.id;
    decomm.rejectedAt = new Date();
    decomm.rejectionReason = req.body.reason || 'Rejected';
    await decomm.save();
    res.json({ success: true, message: 'Decommission request rejected', data: { request: decomm } });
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
    if (!isOwner && !canManageOtherCheckouts(req.user)) {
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
  let categoryQuery = EquipmentCategory.find({}).sort({ name: 1 });
  if (typeof categoryQuery.lean === 'function') categoryQuery = categoryQuery.lean();
  const items = await categoryQuery;
  if (!req.user) {
    res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
  }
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
