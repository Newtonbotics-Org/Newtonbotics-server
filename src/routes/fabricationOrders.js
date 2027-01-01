const express = require('express');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { body, param, validationResult } = require('express-validator');
const { verifyToken } = require('../middleware/auth');
const FabricationOrder = require('../models/FabricationOrder');
const PrintingColour = require('../models/PrintingColour');
const AdminSettings = require('../models/AdminSettings');
const { recordLedgerEntry, toPaise, fromPaise } = require('../services/budgetService');
const { asyncHandler, validationErrorHandler, notFoundErrorHandler } = require('../middleware/errorHandler');
const {
  DOOM_SPECIAL_RATES,
  calculateDoomSpecialPrice,
  calculateLaserEngravingPrice,
  calculateOrderQuotation,
  getRateCard,
} = require('../services/fabricationPricingService');
const {
  validateAndNormalizeIndianMobile,
  validateAndNormalizeEmail,
} = require('../utils/contactValidation');
const {
  sendFabricationOrderReceivedEmail,
  sendFabricationQuotationEmail,
  sendFabricationPaymentConfirmedEmail,
  sendFabricationStatusEmail,
} = require('../services/emailService');
const { cleanupExpiredUnpaidOrders } = require('../services/fabricationOrderExpiryService');
const logger = require('../utils/logger');

const router = express.Router();

const { hasAdminPagePermission, hasFullAdminAccess, hasSubrole } = require('../config/adminPermissions');

function canManageFabricationOrders(user) {
  return hasAdminPagePermission(user, 'orders');
}

function canManageFabricationFinance(user) {
  return hasFullAdminAccess(user) || hasSubrole(user, 'finance_manager');
}

const requireFabricationManager = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ success: false, message: 'Authentication required' });
  }
  if (!canManageFabricationOrders(req.user)) {
    return res.status(403).json({
      success: false,
      message: 'Access denied. Requires Admin, President, Vice-President, Finance Manager, or Fabrication Manager role.',
    });
  }
  next();
};

const requireFabricationFinanceOrAdmin = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ success: false, message: 'Authentication required' });
  }
  if (!canManageFabricationFinance(req.user)) {
    return res.status(403).json({
      success: false,
      message: 'Access denied. Requires Admin, President, Vice-President, or Finance Manager role for financial or deletion actions.',
    });
  }
  next();
};

const fabricationManagersOnly = [verifyToken, requireFabricationManager];
const fabricationFinanceOrAdminOnly = [verifyToken, requireFabricationFinanceOrAdmin];

router.use('/admin', (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  if (req.method === 'GET') {
    if (req.query?.export === 'true' || req.path === '/expiry-dry-run') {
      return exportLimiter(req, res, next);
    }
    return authenticatedReadLimiter(req, res, next);
  }
  return adminMutationLimiter(req, res, next);
});

const { requireTurnstile, getClientIp } = require('../utils/turnstile');
const {
  rejectHoneypot,
  createDuplicateGuard,
  authenticatedReadLimiter,
  adminMutationLimiter,
  exportLimiter,
} = require('../utils/botProtection');
const { enforceIdempotency } = require('../middleware/idempotency');

const orderDuplicateGuard = createDuplicateGuard({
  ttlMs: 2 * 60 * 1000,
  keyBuilder: (req) => {
    const body = req.body;
    if (!body || typeof body !== 'object') return null;
    const email = typeof body.customerEmail === 'string' ? body.customerEmail.trim().toLowerCase() : '';
    const phone = typeof body.customerPhone === 'string' ? body.customerPhone.trim() : '';
    const serviceType = typeof body.serviceType === 'string' ? body.serviceType.trim() : '';
    const modelName = typeof body.modelName === 'string' ? body.modelName.trim() : '';
    const quantity = body.quantity ?? 1;
    if (!email || !serviceType) return null;
    return `order:${email}:${phone}:${serviceType}:${modelName}:${quantity}`;
  },
});

const orderSubmitLimiter = rateLimit({
  windowMs: parseInt(process.env.ORDER_RATE_LIMIT_WINDOW_MS, 10) || 60 * 60 * 1000,
  max: parseInt(process.env.ORDER_RATE_LIMIT_MAX, 10) || 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => getClientIp(req),
  skip: () => process.env.DISABLE_RATE_LIMIT === 'true' || (process.env.NODE_ENV === 'test' && process.env.TEST_BOT_RATE_LIMIT !== 'true'),
  message: { success: false, message: 'Too many order requests. Please try again later.' },
});

function getTokenEncryptionKey() {
  const secret = process.env.FABRICATION_TOKEN_SECRET || process.env.JWT_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('JWT_SECRET or FABRICATION_TOKEN_SECRET must be configured in production');
    }
    return crypto.createHash('sha256').update('newtonbotics-fabrication-dev-key').digest();
  }
  return crypto.createHash('sha256').update(secret).digest();
}

function hashTrackingToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function encryptTrackingToken(token) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getTokenEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(token), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

function decryptTrackingToken(payload) {
  if (!payload || typeof payload !== 'string') return '';
  const parts = payload.split(':');
  if (parts.length !== 3) return '';
  try {
    const iv = Buffer.from(parts[0], 'hex');
    const tag = Buffer.from(parts[1], 'hex');
    const encrypted = Buffer.from(parts[2], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getTokenEncryptionKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

function generateOrderReference() {
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const randomPart = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `NB-ORD-${datePart}-${randomPart}`;
}

function actorName(user) {
  if (!user) return 'System';
  const full = `${user.firstName || ''} ${user.lastName || ''}`.trim();
  return full || user.email || String(user._id || user.id || 'Admin');
}

function validated(req) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) throw validationErrorHandler(errors);
}

async function getPaymentConfig() {
  const envQr = (process.env.FABRICATION_PAYMENT_QR_URL || '').trim();
  const envInstructions = (process.env.FABRICATION_PAYMENT_INSTRUCTIONS || '').trim();
  let dbQr = '';
  let dbInstructions = '';
  try {
    const settings = await AdminSettings.getOrCreateGlobalSettings();
    dbQr = (settings?.fabrication?.paymentQrUrl || '').trim();
    dbInstructions = (settings?.fabrication?.paymentInstructions || '').trim();
  } catch (err) {
    logger.warn('Could not read fabrication payment config from AdminSettings:', err?.message);
  }
  return {
    paymentQrUrl: dbQr || envQr,
    paymentInstructions:
      dbInstructions ||
      envInstructions ||
      'Scan the QR code to pay the quoted amount and include your Order Reference in the payment remarks.',
  };
}

function toPublicTrackingView(order) {
  return {
    orderReference: order.orderReference,
    serviceType: order.serviceType,
    modelName: order.modelName,
    sizingMode: order.sizingMode || (order.modelHeightCm ? 'custom' : 'default'),
    modelHeightCm: order.modelHeightCm ?? null,
    quantity: order.quantity ?? 1,
    estimatedPrepTime: order.estimatedPrepTime || '',
    engravingDimensions: order.engravingDimensions || '',
    engravingImages: Array.isArray(order.engravingImages) ? order.engravingImages : [],
    totalEngravingQuantity: order.totalEngravingQuantity ?? 0,
    colourCount: order.colourCount ?? 1,
    selectedColours: Array.isArray(order.selectedColours) ? order.selectedColours : [],
    status: order.status,
    statusReason: order.statusReason || '',
    quotedAmount: order.quotedAmount ?? null,
    pricingBreakdown: order.pricingBreakdown || null,
    paymentStatus: order.paymentStatus,
    paidAmount: fromPaise(order.paidAmountPaise || 0),
    refundedAmount: fromPaise(order.refundedAmountPaise || 0),
    paymentConfirmedAt: order.paymentConfirmedAt || null,
    estimatedDeliveryDate: order.estimatedDeliveryDate || null,
    deliveryDateHistory: Array.isArray(order.deliveryDateHistory) ? order.deliveryDateHistory : [],
    completedAt: order.completedAt || null,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}

const createOrderValidators = [
  body('customerName').isString().trim().isLength({ min: 2, max: 120 }).withMessage('Full name is required'),
  body('customerPhone')
    .isString()
    .trim()
    .custom((value) => {
      const check = validateAndNormalizeIndianMobile(value);
      if (!check.valid) throw new Error(check.error);
      return true;
    })
    .customSanitizer((value) => validateAndNormalizeIndianMobile(value).value),
  body('customerEmail')
    .isString()
    .trim()
    .custom((value) => {
      const check = validateAndNormalizeEmail(value);
      if (!check.valid) throw new Error(check.error);
      return true;
    })
    .customSanitizer((value) => validateAndNormalizeEmail(value).value),
  body('serviceType')
    .isIn(['3d_printing', 'laser_engraving', 'doom_special'])
    .withMessage('Valid service type is required'),
  body('quantity').optional({ nullable: true }).isInt({ min: 1, max: 5 }).toInt(),
  body('modelName').optional({ nullable: true, checkFalsy: true }).isString().trim().isLength({ min: 2, max: 200 }),
  body('modelUrl')
    .optional({ nullable: true, checkFalsy: true })
    .isString()
    .trim()
    .isURL({ protocols: ['http', 'https'], require_protocol: true })
    .isLength({ max: 1000 }),
  body('sizingMode').optional({ nullable: true }).isIn(['default', 'custom']),
  body('modelHeightCm')
    .optional({ nullable: true, checkFalsy: true })
    .custom((value, { req }) => {
      if (req.body?.sizingMode === 'default') return true;
      const num = Number(value);
      if (!Number.isFinite(num) || num < 0.1 || num > 25) {
        throw new Error('Model height must be between 0.1 and 25 cm (250 mm)');
      }
      return true;
    }),
  body('originalHeightMm').optional({ nullable: true, checkFalsy: true }).isFloat({ gt: 0 }).toFloat(),
  body('engravingDimensions').optional({ nullable: true }).isString().trim().isLength({ max: 120 }),
  body('engravingImages').optional().isArray({ min: 1, max: 20 }),
  body('colourCount').optional({ nullable: true }).isInt({ min: 1, max: 20 }).toInt(),
  body('selectedColours').optional().isArray({ max: 20 }),
  body('selectedColours.*').optional().isString().trim().isLength({ min: 1, max: 50 }),
  body('additionalInstructions').optional({ nullable: true }).isString().trim().isLength({ max: 2000 }),
  body('modelNotes').optional({ nullable: true }).isString().trim().isLength({ max: 2000 }),
];

// Admin-only: Get rate card (do not expose internal pricing configuration publicly)
router.get('/rate-card', ...fabricationManagersOnly, (_req, res) => {
  res.json({ success: true, data: getRateCard() });
});

router.get('/admin/rate-card', ...fabricationManagersOnly, (_req, res) => {
  res.json({ success: true, data: getRateCard() });
});

// Public: Submit a new fabrication order
router.post(
  '/',
  orderSubmitLimiter,
  rejectHoneypot(),
  requireTurnstile(),
  enforceIdempotency(),
  orderDuplicateGuard,
  createOrderValidators,
  asyncHandler(async (req, res) => {
    validated(req);

    const {
      customerName,
      customerPhone,
      customerEmail,
      serviceType,
      modelName,
      modelUrl,
      sizingMode,
      modelHeightCm,
      originalHeightMm,
      engravingDimensions,
      engravingImages,
      quantity,
      colourCount,
      selectedColours,
      additionalInstructions,
      modelNotes,
    } = req.body;

    const phoneCheck = validateAndNormalizeIndianMobile(customerPhone);
    if (!phoneCheck.valid) {
      return res.status(400).json({ success: false, message: phoneCheck.error });
    }
    const emailCheck = validateAndNormalizeEmail(customerEmail);
    if (!emailCheck.valid) {
      return res.status(400).json({ success: false, message: emailCheck.error });
    }
    const normalizedPhone = phoneCheck.value;
    const normalizedEmail = emailCheck.value;

    if (serviceType === 'doom_special' && process.env.DOOM_SPECIAL_ENABLED === 'false') {
      return res.status(403).json({ success: false, message: 'Doom Special orders are currently closed' });
    }

    let doomPricing = null;
    if (serviceType === 'doom_special') {
      try {
        doomPricing = calculateDoomSpecialPrice(quantity ?? 1);
      } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
      }
    }

    let resolvedSizingMode = 'default';
    let resolvedModelHeightCm;

    if (serviceType === '3d_printing') {
      if (!modelName || !String(modelName).trim()) {
        return res.status(400).json({ success: false, message: 'Model name is required for 3D printing orders' });
      }
      if (!modelUrl || !String(modelUrl).trim()) {
        return res.status(400).json({ success: false, message: 'Model URL is required for 3D printing orders' });
      }

      if (originalHeightMm !== undefined && originalHeightMm !== null && originalHeightMm !== '') {
        const origMm = Number(originalHeightMm);
        if (!Number.isFinite(origMm) || origMm <= 0) {
          return res.status(400).json({ success: false, message: 'Original model height must be a positive number.' });
        }
        if (origMm > 250) {
          return res.status(400).json({
            success: false,
            message: 'Original model height exceeds the maximum allowed 25 cm (250 mm).',
          });
        }
      }

      if (sizingMode === 'custom') {
        resolvedSizingMode = 'custom';
        if (modelHeightCm !== undefined && modelHeightCm !== null && modelHeightCm !== '') {
          const h = Number(modelHeightCm);
          if (!Number.isFinite(h) || h <= 0 || h > 25) {
            return res.status(400).json({
              success: false,
              message: 'Custom model height must be between 0.1 and 25 cm (250 mm)',
            });
          }
          resolvedModelHeightCm = h;
        } else {
          return res.status(400).json({
            success: false,
            message: 'Model height (up to 25 cm / 250 mm) is required when custom sizing is selected',
          });
        }
      } else if (sizingMode === 'default') {
        resolvedSizingMode = 'default';
        resolvedModelHeightCm = undefined;
      } else if (modelHeightCm && Number(modelHeightCm) > 0) {
        if (Number(modelHeightCm) > 25) {
          return res.status(400).json({
            success: false,
            message: 'Model height cannot exceed 25 cm (250 mm)',
          });
        }
        resolvedSizingMode = 'custom';
        resolvedModelHeightCm = Number(modelHeightCm);
      } else {
        resolvedSizingMode = 'default';
        resolvedModelHeightCm = undefined;
      }

      if (Array.isArray(selectedColours) && selectedColours.length > 0) {
        const configuredCount = await PrintingColour.countDocuments({});
        if (configuredCount > 0) {
          const activeDocs = await PrintingColour.find({ isActive: true }).select('name normalizedName').lean();
          const activeByNorm = new Map(activeDocs.map((c) => [c.normalizedName, c.name]));
          for (const rawColour of selectedColours) {
            const norm = String(rawColour || '').trim().toLowerCase().replace(/\s+/g, ' ');
            if (!activeByNorm.has(norm)) {
              return res.status(400).json({
                success: false,
                message: `Colour "${rawColour}" is inactive or unavailable for new 3D printing orders.`,
              });
            }
          }
        }
      }
    }

    let computedEngraving = { items: [], totalQuantity: 0 };
    if (serviceType === 'laser_engraving') {
      if (!Array.isArray(engravingImages) || engravingImages.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'At least one engraving image with quantity is required',
        });
      }
      const DISALLOWED_FILE_EXT = /\.(exe|bat|cmd|sh|js|mjs|html|htm|php|py|zip|rar)$/i;
      for (const entry of engravingImages) {
        const fname = typeof entry?.fileName === 'string' ? entry.fileName.trim() : '';
        if (DISALLOWED_FILE_EXT.test(fname)) {
          return res.status(400).json({
            success: false,
            message: `Unsupported file type for "${fname}". Upload PNG, JPG, WEBP, GIF, or SVG images.`,
          });
        }
      }
      try {
        computedEngraving = calculateLaserEngravingPrice(engravingImages);
      } catch (err) {
        return res.status(400).json({ success: false, message: err.message });
      }
    }

    const normalizedColours = Array.isArray(selectedColours)
      ? Array.from(new Set(selectedColours.map((c) => String(c).trim()).filter(Boolean)))
      : [];

    const effectiveColourCount =
      serviceType === '3d_printing'
        ? Math.max(Number(colourCount || 1), normalizedColours.length || 1)
        : 1;

    const resolvedModelName =
      serviceType === 'doom_special'
        ? DOOM_SPECIAL_RATES.productName
        : (typeof modelName === 'string' && modelName.trim()) ||
          (computedEngraving.items.length
            ? computedEngraving.items.length === 1
              ? computedEngraving.items[0].fileName
              : `${computedEngraving.items[0].fileName} (+${computedEngraving.items.length - 1} more)`
            : 'Laser Engraving Order');
    const resolvedModelUrl =
      serviceType === 'doom_special'
        ? DOOM_SPECIAL_RATES.modelUrl
        : (typeof modelUrl === 'string' && modelUrl.trim()) ||
          (computedEngraving.items[0]?.imageUrl || '');

    const trackingToken = crypto.randomBytes(32).toString('hex');
    const trackingTokenHash = hashTrackingToken(trackingToken);
    const trackingTokenEncrypted = encryptTrackingToken(trackingToken);
    const orderReference = generateOrderReference();

    const order = await FabricationOrder.create({
      orderReference,
      trackingTokenHash,
      trackingTokenEncrypted,
      customerName: customerName.trim(),
      customerPhone: normalizedPhone,
      customerEmail: normalizedEmail,
      serviceType,
      modelName: resolvedModelName,
      modelUrl: resolvedModelUrl,
      sizingMode: serviceType === '3d_printing' ? resolvedSizingMode : undefined,
      modelHeightCm: serviceType === '3d_printing' ? resolvedModelHeightCm : undefined,
      quantity: serviceType === 'doom_special' ? doomPricing.quantity : 1,
      estimatedPrepTime: serviceType === 'doom_special' ? DOOM_SPECIAL_RATES.estimatedPrepTime : '',
      engravingDimensions: serviceType === 'laser_engraving' ? engravingDimensions || '' : '',
      engravingImages: serviceType === 'laser_engraving' ? computedEngraving.items : [],
      totalEngravingQuantity: serviceType === 'laser_engraving' ? computedEngraving.totalQuantity : 0,
      colourCount: effectiveColourCount,
      selectedColours: serviceType === '3d_printing' ? normalizedColours : [],
      additionalInstructions: serviceType === 'doom_special' ? '' : additionalInstructions || '',
      modelNotes: serviceType === 'doom_special' ? '' : modelNotes || '',
      status: 'Pending Review',
      paymentStatus: 'unpaid',
      auditHistory: [
        {
          action: 'order_submitted',
          toStatus: 'Pending Review',
          note: 'Order submitted by customer',
          changedByName: customerName,
        },
      ],
    });

    let emailSent = false;
    try {
      const emailResult = await sendFabricationOrderReceivedEmail({ order, trackingToken });
      emailSent = Boolean(emailResult?.sent);
    } catch (err) {
      logger.error('Failed sending order received email:', err);
    }

    res.status(201).json({
      success: true,
      message: 'Order submitted successfully',
      data: {
        orderReference: order.orderReference,
        trackingToken,
        status: order.status,
        serviceType: order.serviceType,
        modelName: order.modelName,
        createdAt: order.createdAt,
        emailSent,
      },
    });
  })
);

// Public: Track order using secure token
router.get(
  '/track/:token',
  [
    param('token')
      .isString()
      .matches(/^[a-f0-9]{64}$/i)
      .withMessage('Invalid tracking token format'),
  ],
  asyncHandler(async (req, res) => {
    validated(req);
    const normalizedToken = String(req.params.token || '').trim().toLowerCase();
    const trackingTokenHash = hashTrackingToken(normalizedToken);
    const order = await FabricationOrder.findOne({ trackingTokenHash, isDeleted: { $ne: true } });
    if (!order || order.isDeleted) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }
    res.json({ success: true, data: { order: toPublicTrackingView(order) } });
  })
);

// Admin: Get and update payment QR configuration
router.get(
  '/admin/payment-config',
  ...fabricationManagersOnly,
  asyncHandler(async (_req, res) => {
    const config = await getPaymentConfig();
    res.json({ success: true, data: config });
  })
);

router.put(
  '/admin/payment-config',
  ...fabricationFinanceOrAdminOnly,
  [
    body('paymentQrUrl')
      .optional({ nullable: true, checkFalsy: true })
      .isURL({ protocols: ['http', 'https'], require_protocol: true })
      .isLength({ max: 1000 }),
    body('paymentInstructions').optional({ nullable: true }).isString().trim().isLength({ max: 2000 }),
  ],
  asyncHandler(async (req, res) => {
    validated(req);
    const settings = await AdminSettings.getOrCreateGlobalSettings();
    settings.fabrication = settings.fabrication || {};
    if (Object.prototype.hasOwnProperty.call(req.body, 'paymentQrUrl')) {
      settings.fabrication.paymentQrUrl = typeof req.body.paymentQrUrl === 'string' ? req.body.paymentQrUrl.trim() : '';
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'paymentInstructions')) {
      settings.fabrication.paymentInstructions = typeof req.body.paymentInstructions === 'string' ? req.body.paymentInstructions.trim() : '';
    }
    settings.updatedBy = req.user._id || req.user.id;
    await settings.save();
    res.json({ success: true, data: await getPaymentConfig() });
  })
);

// Admin: List fabrication orders (All Time by default, with optional pagination & date filters)
router.get(
  '/admin',
  ...fabricationManagersOnly,
  asyncHandler(async (req, res) => {
    const filter = { isDeleted: { $ne: true } };
    if (req.query.status && FabricationOrder.ORDER_STATUSES.includes(req.query.status)) {
      filter.status = req.query.status;
    }
    if (req.query.serviceType && FabricationOrder.SERVICE_TYPES.includes(req.query.serviceType)) {
      filter.serviceType = req.query.serviceType;
    }
    if (typeof req.query.q === 'string' && req.query.q.trim()) {
      const escaped = req.query.q.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(escaped, 'i');
      filter.$or = [{ orderReference: regex }, { modelName: regex }, { customerName: regex }];
    }
    if (req.query.startDate || req.query.endDate) {
      const createdAtFilter = {};
      if (req.query.startDate) {
        const start = new Date(req.query.startDate);
        if (!Number.isNaN(start.getTime())) createdAtFilter.$gte = start;
      }
      if (req.query.endDate) {
        const end = new Date(req.query.endDate);
        if (!Number.isNaN(end.getTime())) createdAtFilter.$lte = end;
      }
      if (Object.keys(createdAtFilter).length > 0) {
        filter.createdAt = createdAtFilter;
      }
    }

    const parsedPage = Math.max(1, parseInt(req.query.page, 10) || 1);
    const parsedLimit = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 500));
    const skip = (parsedPage - 1) * parsedLimit;

    const baseQuery = FabricationOrder.find(filter).sort({ createdAt: -1 });
    if (skip > 0 && typeof baseQuery.skip === 'function') {
      baseQuery.skip(skip);
    }
    const [items, total] = await Promise.all([
      baseQuery.limit(parsedLimit),
      typeof FabricationOrder.countDocuments === 'function'
        ? FabricationOrder.countDocuments(filter)
        : Promise.resolve(null),
    ]);

    const totalCount = typeof total === 'number' ? total : items.length;
    const totalPages = Math.max(1, Math.ceil(totalCount / parsedLimit));
    const filamentSummary = computeFilamentUsageSummary(items);
    res.json({
      success: true,
      data: {
        items,
        filamentSummary,
        pagination: {
          page: parsedPage,
          limit: parsedLimit,
          total: totalCount,
          totalPages,
          hasMore: parsedPage < totalPages,
        },
      },
    });
  })
);

// Admin: Dry-run report of expired unpaid orders (30+ days)
router.get(
  '/admin/expiry-dry-run',
  ...fabricationManagersOnly,
  asyncHandler(async (_req, res) => {
    const report = await cleanupExpiredUnpaidOrders({ dryRun: true });
    res.json({ success: true, data: report });
  })
);

// Admin: Get single order detail
router.get(
  '/admin/:id',
  ...fabricationManagersOnly,
  [param('id').isMongoId()],
  asyncHandler(async (req, res) => {
    validated(req);
    const item = await FabricationOrder.findById(req.params.id);
    if (!item || item.isDeleted) throw notFoundErrorHandler('Fabrication order');
    res.json({ success: true, data: { item } });
  })
);

// Admin: Calculate quotation, approve order, and send payment request email
router.post(
  '/admin/:id/quote',
  ...fabricationManagersOnly,
  [
    param('id').isMongoId(),
    body('estimatedWeightGrams').optional({ nullable: true }).isFloat({ min: 0.1, max: 100000 }).toFloat(),
    body('estimatedPrintTimeHours').optional({ nullable: true }).isInt({ min: 0, max: 1000 }).toInt(),
    body('estimatedPrintTimeMinutes').optional({ nullable: true }).isInt({ min: 0, max: 59 }).toInt(),
    body('estimatedTotalPrintMinutes').optional({ nullable: true }).isInt({ min: 0, max: 60000 }).toInt(),
    body('estimatedPrintHours').optional({ nullable: true }).isFloat({ min: 0, max: 1000 }).toFloat(),
    body('internalNotes').optional({ nullable: true }).isString().trim().isLength({ max: 2000 }),
  ],
  asyncHandler(async (req, res) => {
    validated(req);
    const existing = await FabricationOrder.findById(req.params.id).select('+trackingTokenEncrypted');
    if (!existing || existing.isDeleted) throw notFoundErrorHandler('Fabrication order');
    if (existing.status !== 'Pending Review') {
      return res.status(409).json({
        success: false,
        message: `Cannot quote order from status "${existing.status}". Order must be in "Pending Review".`,
      });
    }

    let breakdown;
    try {
      breakdown = calculateOrderQuotation({
        serviceType: existing.serviceType,
        weightGrams: req.body.estimatedWeightGrams,
        printTimeHours: req.body.estimatedPrintTimeHours,
        printTimeMinutes: req.body.estimatedPrintTimeMinutes,
        totalPrintMinutes: req.body.estimatedTotalPrintMinutes,
        printHours: req.body.estimatedPrintHours,
        colourCount: existing.colourCount || 1,
        engravingImages: existing.engravingImages || [],
        quantity: existing.quantity || 1,
      });
    } catch (err) {
      return res.status(400).json({ success: false, message: err.message });
    }

    const now = new Date();
    const userId = req.user._id || req.user.id;
    const managerName = actorName(req.user);

    const updated = await FabricationOrder.findOneAndUpdate(
      { _id: req.params.id, status: 'Pending Review' },
      {
        $set: {
          estimatedWeightGrams:
            existing.serviceType === '3d_printing' ? req.body.estimatedWeightGrams : undefined,
          estimatedPrintTimeHours:
            existing.serviceType === '3d_printing' ? breakdown.printTimeHours : undefined,
          estimatedPrintTimeMinutes:
            existing.serviceType === '3d_printing' ? breakdown.printTimeMinutes : undefined,
          estimatedTotalPrintMinutes:
            existing.serviceType === '3d_printing' ? breakdown.totalMinutes : undefined,
          estimatedPrintHours:
            existing.serviceType === '3d_printing'
              ? Math.round((breakdown.totalMinutes / 60) * 100) / 100
              : undefined,
          quotedAmount: breakdown.total,
          pricingBreakdown: breakdown,
          quotedAt: now,
          quotedBy: userId,
          status: 'Awaiting Payment',
          paymentStatus: 'unpaid',
          ...(typeof req.body.internalNotes === 'string' ? { internalNotes: req.body.internalNotes } : {}),
        },
        $push: {
          auditHistory: {
            action: 'order_quoted',
            fromStatus: 'Pending Review',
            toStatus: 'Awaiting Payment',
            quotedAmount: breakdown.total,
            note: `Quotation approved: ₹${breakdown.total}`,
            changedBy: userId,
            changedByName: managerName,
            changedAt: now,
          },
        },
      },
      { new: true, runValidators: true }
    );

    if (!updated) {
      return res.status(409).json({
        success: false,
        message: 'Order status changed concurrently; refresh and try again.',
      });
    }

    let emailSent = false;
    try {
      const paymentConfig = await getPaymentConfig();
      const trackingToken = decryptTrackingToken(existing.trackingTokenEncrypted);
      const emailResult = await sendFabricationQuotationEmail({
        order: updated,
        trackingToken,
        paymentQrUrl: paymentConfig.paymentQrUrl,
        paymentInstructions: paymentConfig.paymentInstructions,
      });
      emailSent = Boolean(emailResult?.sent);
    } catch (err) {
      logger.error('Failed sending quotation email:', err);
    }

    res.json({ success: true, data: { item: updated, emailSent } });
  })
);

// Public: List available 3D printing colours (active only for public; ?includeInactive=true for admins)
router.get(
  '/colours',
  asyncHandler(async (req, res) => {
    const filter = {};
    if (req.query.includeInactive !== 'true') {
      filter.isActive = true;
    }
    const items = await PrintingColour.find(filter).sort({ name: 1 }).lean();
    res.json({ success: true, data: { items } });
  })
);

// Admin: Create a 3D printing colour
router.post(
  '/admin/colours',
  ...fabricationManagersOnly,
  [
    body('name').isString().trim().isLength({ min: 1, max: 50 }),
    body('hexCode').optional({ nullable: true, checkFalsy: true }).matches(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i).withMessage('Valid hex colour code required (e.g. #111827)'),
    body('isActive').optional().isBoolean().toBoolean(),
  ],
  asyncHandler(async (req, res) => {
    validated(req);
    const cleanName = String(req.body.name).trim().replace(/\s+/g, ' ');
    const normalizedName = cleanName.toLowerCase();
    const existing = await PrintingColour.findOne({ normalizedName });
    if (existing) {
      return res.status(409).json({ success: false, message: `Colour "${existing.name}" already exists.` });
    }
    const userId = req.user._id || req.user.id;
    const created = await PrintingColour.create({
      name: cleanName,
      normalizedName,
      hexCode: req.body.hexCode || '',
      isActive: req.body.isActive !== undefined ? Boolean(req.body.isActive) : true,
      createdBy: userId,
      updatedBy: userId,
    });
    res.status(201).json({ success: true, data: { item: created } });
  })
);

// Admin: Update or activate/deactivate a 3D printing colour
router.put(
  '/admin/colours/:colourId',
  ...fabricationManagersOnly,
  [
    param('colourId').isMongoId(),
    body('name').optional().isString().trim().isLength({ min: 1, max: 50 }),
    body('hexCode').optional({ nullable: true, checkFalsy: true }).matches(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i),
    body('isActive').optional().isBoolean().toBoolean(),
  ],
  asyncHandler(async (req, res) => {
    validated(req);
    const colour = await PrintingColour.findById(req.params.colourId);
    if (!colour) throw notFoundErrorHandler('Printing colour');

    if (req.body.name !== undefined) {
      const cleanName = String(req.body.name).trim().replace(/\s+/g, ' ');
      const normalizedName = cleanName.toLowerCase();
      const dup = await PrintingColour.findOne({ normalizedName, _id: { $ne: colour._id } });
      if (dup) {
        return res.status(409).json({ success: false, message: `Colour "${dup.name}" already exists.` });
      }
      colour.name = cleanName;
      colour.normalizedName = normalizedName;
    }
    if (req.body.hexCode !== undefined) colour.hexCode = req.body.hexCode || '';
    if (req.body.isActive !== undefined) colour.isActive = Boolean(req.body.isActive);
    colour.updatedBy = req.user._id || req.user.id;
    await colour.save();
    res.json({ success: true, data: { item: colour } });
  })
);

// Admin: Update selected colour(s) on an individual order
router.put(
  '/admin/:id/colour',
  ...fabricationManagersOnly,
  [
    param('id').isMongoId(),
    body('selectedColours').isArray({ min: 1, max: 20 }),
    body('selectedColours.*').isString().trim().isLength({ min: 1, max: 50 }),
    body('note').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
  ],
  asyncHandler(async (req, res) => {
    validated(req);
    const existing = await FabricationOrder.findById(req.params.id);
    if (!existing || existing.isDeleted) throw notFoundErrorHandler('Fabrication order');

    const prevColours = Array.isArray(existing.selectedColours) ? existing.selectedColours : [];
    const nextColours = Array.from(new Set(req.body.selectedColours.map((c) => String(c).trim()).filter(Boolean)));
    const userId = req.user._id || req.user.id;
    const managerName = actorName(req.user);

    const updated = await FabricationOrder.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          selectedColours: nextColours,
          colourCount: Math.max(1, nextColours.length),
        },
        $push: {
          auditHistory: {
            action: 'colour_updated',
            note:
              req.body.note ||
              `Colours updated from [${prevColours.join(', ') || 'None'}] to [${nextColours.join(', ')}]`,
            changedBy: userId,
            changedByName: managerName,
            changedAt: new Date(),
          },
        },
      },
      { new: true, runValidators: true }
    );

    res.json({ success: true, data: { item: updated } });
  })
);

// Admin: Set or update expected delivery date with full change history
router.put(
  '/admin/:id/delivery-date',
  ...fabricationManagersOnly,
  [
    param('id').isMongoId(),
    body('estimatedDeliveryDate').isISO8601().withMessage('Valid delivery date is required'),
    body('reason').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
  ],
  asyncHandler(async (req, res) => {
    validated(req);
    const nextDate = new Date(req.body.estimatedDeliveryDate);
    if (Number.isNaN(nextDate.getTime())) {
      return res.status(400).json({ success: false, message: 'Invalid delivery date.' });
    }
    const minValid = new Date('2020-01-01T00:00:00Z');
    const maxValid = new Date('2100-01-01T00:00:00Z');
    if (nextDate < minValid || nextDate > maxValid) {
      return res.status(400).json({ success: false, message: 'Delivery date is out of valid range.' });
    }

    const existing = await FabricationOrder.findById(req.params.id);
    if (!existing || existing.isDeleted) throw notFoundErrorHandler('Fabrication order');

    const now = new Date();
    const userId = req.user._id || req.user.id;
    const managerName = actorName(req.user);
    const previousDate = existing.estimatedDeliveryDate || null;

    const updated = await FabricationOrder.findByIdAndUpdate(
      req.params.id,
      {
        $set: { estimatedDeliveryDate: nextDate },
        $push: {
          deliveryDateHistory: {
            previousDate,
            newDate: nextDate,
            reason: req.body.reason || '',
            changedBy: userId,
            changedByName: managerName,
            changedAt: now,
          },
          auditHistory: {
            action: 'delivery_date_updated',
            note: `Delivery date set to ${nextDate.toISOString().split('T')[0]}${req.body.reason ? ` (${req.body.reason})` : ''}`,
            changedBy: userId,
            changedByName: managerName,
            changedAt: now,
          },
        },
      },
      { new: true, runValidators: true }
    );

    res.json({ success: true, data: { item: updated } });
  })
);

// Admin: Manually confirm payment receipt (supports full and partial payments, integrated with budget ledger)
router.post(
  '/admin/:id/confirm-payment',
  ...fabricationFinanceOrAdminOnly,
  enforceIdempotency({ cleanupOnServerError: false }),
  [
    param('id').isMongoId(),
    body('amount').optional({ nullable: true }).isFloat({ gt: 0, max: 10000000 }),
    body('paymentReference').optional({ nullable: true }).isString().trim().isLength({ max: 120 }),
    body('note').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
  ],
  asyncHandler(async (req, res) => {
    validated(req);
    const existing = await FabricationOrder.findById(req.params.id).select('+trackingTokenEncrypted');
    if (!existing || existing.isDeleted) throw notFoundErrorHandler('Fabrication order');
    if (existing.paymentStatus === 'paid' || existing.status === 'Payment Received') {
      return res.status(409).json({
        success: false,
        message: 'Payment has already been confirmed for this order.',
      });
    }
    if (!['Awaiting Payment'].includes(existing.status)) {
      return res.status(409).json({
        success: false,
        message: `Cannot confirm payment while order is "${existing.status}". Order must be "Awaiting Payment".`,
      });
    }

    const quotedPaise = toPaise(existing.quotedAmount || 0);
    const alreadyPaidPaise = Number(existing.paidAmountPaise || 0);
    const remainingPaise = Math.max(0, quotedPaise - alreadyPaidPaise);
    const requestedPaise =
      req.body.amount !== undefined && req.body.amount !== null
        ? toPaise(req.body.amount)
        : remainingPaise;

    if (!Number.isInteger(requestedPaise) || requestedPaise <= 0) {
      return res.status(400).json({ success: false, message: 'Payment amount must be greater than zero.' });
    }
    if (quotedPaise > 0 && requestedPaise > remainingPaise) {
      return res.status(400).json({
        success: false,
        message: `Payment amount exceeds remaining balance (₹${fromPaise(remainingPaise)}).`,
      });
    }

    const paymentRef = String(req.body.paymentReference || '').trim();
    if (
      paymentRef &&
      Array.isArray(existing.payments) &&
      existing.payments.some((p) => p.type === 'payment' && p.paymentReference === paymentRef)
    ) {
      return res.status(409).json({
        success: false,
        message: `Duplicate payment reference "${paymentRef}" already recorded for this order.`,
      });
    }

    const now = new Date();
    const userId = req.user._id || req.user.id;
    const managerName = actorName(req.user);
    const nextPaidPaise = alreadyPaidPaise + requestedPaise;
    const isFullyPaid = quotedPaise <= 0 || nextPaidPaise >= quotedPaise;
    const nextPaymentStatus = isFullyPaid ? 'paid' : 'partial';
    const nextOrderStatus = isFullyPaid ? 'Payment Received' : 'Awaiting Payment';
    const estimatedDeliveryDate =
      existing.estimatedDeliveryDate || (isFullyPaid ? new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000) : undefined);

    const paymentSubId = new (require('mongoose').Types.ObjectId)();
    const idempotencyKey = paymentRef
      ? `order_payment:${existing._id}:${paymentRef}`
      : `order_payment:${existing._id}:${paymentSubId}`;

    const budgetResult = await recordLedgerEntry({
      transactionType: 'order_payment',
      direction: 'credit',
      amountPaise: requestedPaise,
      description: `${isFullyPaid ? 'Order payment' : 'Partial order payment'} for ${existing.orderReference} (${existing.customerName})`,
      reason: req.body.note || (paymentRef ? `Payment ref ${paymentRef}` : 'Order payment confirmed'),
      idempotencyKey,
      linkedOrderId: existing._id,
      linkedOrderReference: existing.orderReference,
      linkedPaymentReference: paymentRef,
      performedBy: userId,
      performedByName: managerName,
    });

    const updated = await FabricationOrder.findOneAndUpdate(
      { _id: req.params.id, status: 'Awaiting Payment', paidAmountPaise: alreadyPaidPaise },
      {
        $set: {
          status: nextOrderStatus,
          paymentStatus: nextPaymentStatus,
          paidAmountPaise: nextPaidPaise,
          paymentConfirmedAt: now,
          paymentConfirmedBy: userId,
          ...(paymentRef ? { paymentReference: paymentRef } : {}),
          ...(estimatedDeliveryDate ? { estimatedDeliveryDate } : {}),
        },
        $push: {
          payments: {
            _id: paymentSubId,
            type: 'payment',
            amount: fromPaise(requestedPaise),
            amountPaise: requestedPaise,
            paymentReference: paymentRef,
            note: req.body.note || '',
            recordedBy: userId,
            recordedByName: managerName,
            recordedAt: now,
          },
          auditHistory: {
            action: isFullyPaid ? 'payment_confirmed' : 'partial_payment_confirmed',
            fromStatus: existing.status,
            toStatus: nextOrderStatus,
            note:
              req.body.note ||
              `${isFullyPaid ? 'Full' : 'Partial'} payment of ₹${fromPaise(requestedPaise)} confirmed${paymentRef ? ` (${paymentRef})` : ''}`,
            changedBy: userId,
            changedByName: managerName,
            changedAt: now,
          },
        },
      },
      { new: true, runValidators: true }
    );

    if (!updated) {
      return res.status(409).json({
        success: false,
        message: 'Payment confirmation conflicted with a concurrent update.',
      });
    }

    let emailSent = false;
    if (isFullyPaid) {
      try {
        const trackingToken = decryptTrackingToken(existing.trackingTokenEncrypted);
        const emailResult = await sendFabricationPaymentConfirmedEmail({
          order: updated,
          trackingToken,
        });
        emailSent = Boolean(emailResult?.sent);
      } catch (err) {
        logger.error('Failed sending payment confirmation email:', err);
      }
    }

    res.json({ success: true, data: { item: updated, emailSent, budgetTransaction: budgetResult.transaction } });
  })
);

// Admin: Record refund / payment reversal (creates linked debit in budget ledger without deleting history)
router.post(
  '/admin/:id/refund',
  ...fabricationFinanceOrAdminOnly,
  enforceIdempotency({ cleanupOnServerError: false }),
  [
    param('id').isMongoId(),
    body('amount').isFloat({ gt: 0, max: 10000000 }),
    body('reason').isString().trim().isLength({ min: 3, max: 500 }),
    body('paymentReference').optional({ nullable: true }).isString().trim().isLength({ max: 120 }),
  ],
  asyncHandler(async (req, res) => {
    validated(req);
    const existing = await FabricationOrder.findById(req.params.id);
    if (!existing || existing.isDeleted) throw notFoundErrorHandler('Fabrication order');

    const refundPaise = toPaise(req.body.amount);
    const paidPaise = Number(existing.paidAmountPaise || (existing.paymentStatus === 'paid' ? toPaise(existing.quotedAmount || 0) : 0));
    const alreadyRefundedPaise = Number(existing.refundedAmountPaise || 0);
    const refundablePaise = Math.max(0, paidPaise - alreadyRefundedPaise);

    if (refundPaise > refundablePaise) {
      return res.status(400).json({
        success: false,
        message: `Refund exceeds refundable paid balance (₹${fromPaise(refundablePaise)}).`,
      });
    }

    const now = new Date();
    const userId = req.user._id || req.user.id;
    const managerName = actorName(req.user);
    const refundSubId = new (require('mongoose').Types.ObjectId)();
    const ref = String(req.body.paymentReference || '').trim();
    const idempotencyKey = ref ? `order_refund:${existing._id}:${ref}` : `order_refund:${existing._id}:${refundSubId}`;

    const budgetResult = await recordLedgerEntry({
      transactionType: 'order_refund',
      direction: 'debit',
      amountPaise: refundPaise,
      description: `Order refund for ${existing.orderReference} (${existing.customerName})`,
      reason: req.body.reason,
      idempotencyKey,
      linkedOrderId: existing._id,
      linkedOrderReference: existing.orderReference,
      linkedPaymentReference: ref,
      performedBy: userId,
      performedByName: managerName,
      allowNegative: false,
    });

    const nextRefundedPaise = alreadyRefundedPaise + refundPaise;
    const nextPaymentStatus = nextRefundedPaise >= paidPaise ? 'refunded' : existing.paymentStatus;

    const updated = await FabricationOrder.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          refundedAmountPaise: nextRefundedPaise,
          paymentStatus: nextPaymentStatus,
        },
        $push: {
          payments: {
            _id: refundSubId,
            type: 'refund',
            amount: fromPaise(refundPaise),
            amountPaise: refundPaise,
            paymentReference: ref,
            note: req.body.reason,
            recordedBy: userId,
            recordedByName: managerName,
            recordedAt: now,
          },
          auditHistory: {
            action: 'payment_refunded',
            note: `Refunded ₹${fromPaise(refundPaise)}: ${req.body.reason}`,
            changedBy: userId,
            changedByName: managerName,
            changedAt: now,
          },
        },
      },
      { new: true, runValidators: true }
    );

    res.json({ success: true, data: { item: updated, budgetTransaction: budgetResult.transaction } });
  })
);

// Admin: Transition order status (Processing, Completed, Rejected, Cancelled)
router.post(
  '/admin/:id/status',
  ...fabricationManagersOnly,
  [
    param('id').isMongoId(),
    body('status').isIn(['Processing', 'Completed', 'Rejected', 'Cancelled']),
    body('reason').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
  ],
  asyncHandler(async (req, res) => {
    validated(req);
    const { status: targetStatus, reason = '' } = req.body;
    const existing = await FabricationOrder.findById(req.params.id).select('+trackingTokenEncrypted');
    if (!existing || existing.isDeleted) throw notFoundErrorHandler('Fabrication order');

    if (targetStatus === 'Processing' && existing.paymentStatus !== 'paid') {
      return res.status(409).json({
        success: false,
        message: 'Order cannot enter Processing before payment receipt is confirmed.',
      });
    }

    const allowedSourceByTarget = {
      Processing: ['Payment Received'],
      Completed: ['Processing'],
      Rejected: ['Pending Review', 'Awaiting Payment'],
      Cancelled: ['Pending Review', 'Awaiting Payment'],
    };

    const allowedSources = allowedSourceByTarget[targetStatus] || [];
    if (!allowedSources.includes(existing.status)) {
      return res.status(409).json({
        success: false,
        message: `Invalid transition from "${existing.status}" to "${targetStatus}".`,
      });
    }

    if ((targetStatus === 'Rejected' || targetStatus === 'Cancelled') && !String(reason).trim()) {
      return res.status(400).json({
        success: false,
        message: `A reason is required when marking an order as ${targetStatus}.`,
      });
    }

    const now = new Date();
    const userId = req.user._id || req.user.id;
    const managerName = actorName(req.user);

    const queryFilter = { _id: req.params.id, status: existing.status };
    if (targetStatus === 'Processing' || targetStatus === 'Completed') {
      queryFilter.paymentStatus = 'paid';
    }

    const updated = await FabricationOrder.findOneAndUpdate(
      queryFilter,
      {
        $set: {
          status: targetStatus,
          ...(reason ? { statusReason: reason } : {}),
          ...(targetStatus === 'Completed' ? { completedAt: now } : {}),
        },
        $push: {
          auditHistory: {
            action: `status_${targetStatus.toLowerCase()}`,
            fromStatus: existing.status,
            toStatus: targetStatus,
            note: reason || `Status updated to ${targetStatus}`,
            changedBy: userId,
            changedByName: managerName,
            changedAt: now,
          },
        },
      },
      { new: true, runValidators: true }
    );

    if (!updated) {
      return res.status(409).json({
        success: false,
        message: 'Order status changed concurrently; refresh and try again.',
      });
    }

    let emailSent = false;
    try {
      const trackingToken = decryptTrackingToken(existing.trackingTokenEncrypted);
      const emailResult = await sendFabricationStatusEmail({
        order: updated,
        trackingToken,
        statusLabel: targetStatus,
        reason,
      });
      emailSent = Boolean(emailResult?.sent);
    } catch (err) {
      logger.error('Failed sending status update email:', err);
    }

    res.json({ success: true, data: { item: updated, emailSent } });
  })
);

function isOrderExcludedFromFilamentTotals(order) {
  if (!order || order.isDeleted) return true;
  if (order.status !== 'Completed') return true;
  if (String(order.paymentStatus ?? '').trim().toLowerCase() === 'refunded') return true;
  return false;
}

function computeFilamentUsageSummary(orders) {
  const byColourMap = new Map();
  let totalGrams = 0;
  let recordedOrdersCount = 0;

  for (const order of Array.isArray(orders) ? orders : []) {
    if (isOrderExcludedFromFilamentTotals(order)) continue;
    const entries = Array.isArray(order.filamentUsageByColour) ? order.filamentUsageByColour : [];
    const hasRecordedEntries = entries.length > 0;
    const hasRecordedTotal = typeof order.totalFilamentUsedGrams === 'number' && Number.isFinite(order.totalFilamentUsedGrams);
    if (!hasRecordedEntries && !hasRecordedTotal) continue;

    recordedOrdersCount += 1;
    if (hasRecordedEntries) {
      for (const entry of entries) {
        const colour = String(entry?.colour || '').trim();
        const grams = Number(entry?.grams);
        if (!colour || !Number.isFinite(grams) || grams < 0) continue;
        totalGrams += grams;
        const key = colour.toLowerCase();
        const existing = byColourMap.get(key);
        if (existing) {
          existing.grams += grams;
        } else {
          byColourMap.set(key, { colour, grams });
        }
      }
    } else if (hasRecordedTotal) {
      const grams = Number(order.totalFilamentUsedGrams);
      if (grams >= 0) {
        totalGrams += grams;
        const fallbackColour =
          Array.isArray(order.selectedColours) && order.selectedColours.length === 1
            ? order.selectedColours[0]
            : 'Unspecified';
        const key = fallbackColour.toLowerCase();
        const existing = byColourMap.get(key);
        if (existing) {
          existing.grams += grams;
        } else {
          byColourMap.set(key, { colour: fallbackColour, grams });
        }
      }
    }
  }

  const roundedTotalGrams = Math.round(totalGrams * 1000) / 1000;
  const byColour = Array.from(byColourMap.values())
    .map((item) => {
      const grams = Math.round(item.grams * 1000) / 1000;
      return {
        colour: item.colour,
        grams,
        kilograms: Math.round((grams / 1000) * 1000000) / 1000000,
      };
    })
    .sort((a, b) => b.grams - a.grams);

  return {
    totalGrams: roundedTotalGrams,
    totalKilograms: Math.round((roundedTotalGrams / 1000) * 1000000) / 1000000,
    recordedOrdersCount,
    byColour,
  };
}

// Admin: Soft delete a fabrication order (preserves audit trail and related financial records)
router.delete(
  '/admin/:id',
  ...fabricationFinanceOrAdminOnly,
  [
    param('id').isMongoId(),
    body('reason').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
  ],
  asyncHandler(async (req, res) => {
    validated(req);
    const existing = await FabricationOrder.findById(req.params.id);
    if (!existing || existing.isDeleted) {
      throw notFoundErrorHandler('Fabrication order');
    }

    const now = new Date();
    const userId = req.user._id || req.user.id;
    const managerName = actorName(req.user);
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';

    const updated = await FabricationOrder.findOneAndUpdate(
      { _id: req.params.id, isDeleted: { $ne: true } },
      {
        $set: {
          isDeleted: true,
          deletedAt: now,
          deletedBy: userId,
          deletedByName: managerName,
          deleteReason: reason,
        },
        $push: {
          auditHistory: {
            action: 'order_deleted',
            fromStatus: existing.status,
            toStatus: existing.status,
            note: reason ? `Order deleted: ${reason}` : 'Order deleted by admin',
            changedBy: userId,
            changedByName: managerName,
            changedAt: now,
          },
        },
      },
      { new: true, runValidators: true }
    );

    if (!updated) {
      throw notFoundErrorHandler('Fabrication order');
    }

    logger.info(`Fabrication order ${updated.orderReference} soft-deleted by ${managerName}`);

    res.json({
      success: true,
      message: `Order ${updated.orderReference} deleted successfully`,
      data: {
        id: updated._id,
        orderReference: updated.orderReference,
        deletedAt: updated.deletedAt,
      },
    });
  })
);

// Admin: Record or update actual filament usage (grams per colour) for an order
router.put(
  '/admin/:id/filament-usage',
  ...fabricationManagersOnly,
  [
    param('id').isMongoId(),
    body('entries')
      .isArray({ min: 1, max: 20 })
      .withMessage('Provide at least one filament colour usage entry.'),
    body('entries.*.colour')
      .isString()
      .trim()
      .isLength({ min: 1, max: 50 })
      .withMessage('Each filament entry must include a valid colour name.'),
    body('entries.*.grams')
      .isFloat({ min: 0, max: 100000 })
      .withMessage('Filament usage in grams must be a non-negative number (0–100000).')
      .toFloat(),
    body('note').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
  ],
  asyncHandler(async (req, res) => {
    validated(req);
    const existing = await FabricationOrder.findById(req.params.id);
    if (!existing || existing.isDeleted) {
      throw notFoundErrorHandler('Fabrication order');
    }
    if (existing.serviceType === 'laser_engraving') {
      return res.status(400).json({
        success: false,
        message: 'Filament usage tracking applies only to 3D printing and Doom Special orders.',
      });
    }

    const normalizedEntries = [];
    const seenColours = new Set();
    let totalGrams = 0;

    for (const raw of req.body.entries) {
      const colour = String(raw.colour || '').trim();
      const grams = Math.round(Number(raw.grams) * 1000) / 1000;
      if (!colour || !Number.isFinite(grams) || grams < 0) {
        return res.status(400).json({
          success: false,
          message: 'Each filament entry requires a colour name and non-negative numeric grams.',
        });
      }
      const key = colour.toLowerCase();
      if (seenColours.has(key)) {
        return res.status(400).json({
          success: false,
          message: `Duplicate filament colour "${colour}" in usage entries.`,
        });
      }
      seenColours.add(key);
      totalGrams += grams;
      normalizedEntries.push({ colour, grams });
    }

    const roundedTotal = Math.round(totalGrams * 1000) / 1000;
    const now = new Date();
    const userId = req.user._id || req.user.id;
    const managerName = actorName(req.user);
    const note = typeof req.body.note === 'string' ? req.body.note.trim() : '';

    const updated = await FabricationOrder.findOneAndUpdate(
      { _id: req.params.id, isDeleted: { $ne: true } },
      {
        $set: {
          filamentUsageByColour: normalizedEntries,
          totalFilamentUsedGrams: roundedTotal,
          filamentUsageRecordedAt: now,
          filamentUsageRecordedBy: userId,
          filamentUsageRecordedByName: managerName,
        },
        $push: {
          auditHistory: {
            action: 'filament_usage_updated',
            fromStatus: existing.status,
            toStatus: existing.status,
            note: `Filament usage recorded: ${roundedTotal} g (${normalizedEntries
              .map((e) => `${e.colour}: ${e.grams} g`)
              .join(', ')})${note ? ` — ${note}` : ''}`,
            changedBy: userId,
            changedByName: managerName,
            changedAt: now,
          },
        },
      },
      { new: true, runValidators: true }
    );

    if (!updated) {
      throw notFoundErrorHandler('Fabrication order');
    }

    res.json({
      success: true,
      message: `Filament usage recorded (${roundedTotal} g)`,
      data: { item: updated },
    });
  })
);

module.exports = router;
module.exports.canManageFabricationOrders = canManageFabricationOrders;
module.exports.hashTrackingToken = hashTrackingToken;
module.exports.computeFilamentUsageSummary = computeFilamentUsageSummary;
module.exports.isOrderExcludedFromFilamentTotals = isOrderExcludedFromFilamentTotals;
