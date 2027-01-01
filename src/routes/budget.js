const express = require('express');
const { body, query, validationResult } = require('express-validator');
const { verifyToken } = require('../middleware/auth');
const { asyncHandler, validationErrorHandler, authorizationErrorHandler } = require('../middleware/errorHandler');
const { hasFullAdminAccess, hasSubrole } = require('../config/adminPermissions');
const { authenticatedReadLimiter, adminMutationLimiter } = require('../utils/botProtection');
const { enforceIdempotency } = require('../middleware/idempotency');
const BudgetTransaction = require('../models/BudgetTransaction');
const {
  initializeBudget,
  recordManualAdjustment,
  getBudgetOverview,
} = require('../services/budgetService');

const router = express.Router();

router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method === 'GET' || req.method === 'HEAD') {
    return authenticatedReadLimiter(req, res, next);
  }
  return adminMutationLimiter(req, res, next);
});

function canManageBudget(user) {
  return hasFullAdminAccess(user) || hasSubrole(user, 'finance_manager');
}

function requireBudgetAccess(req, _res, next) {
  if (!req.user || !canManageBudget(req.user)) {
    return next(
      authorizationErrorHandler(
        'Access denied. Only Admin, Lab President, Lab Vice President, or Finance Manager can access Budget Management.'
      )
    );
  }
  return next();
}

function actorName(user) {
  return [user.firstName, user.lastName].filter(Boolean).join(' ').trim() || user.email || 'Admin';
}

// GET /api/budget - Overview + filtered transaction history
router.get(
  '/',
  verifyToken,
  requireBudgetAccess,
  [
    query('type').optional({ checkFalsy: true }).isIn(BudgetTransaction.TRANSACTION_TYPES),
    query('startDate').optional({ checkFalsy: true }).isISO8601(),
    query('endDate').optional({ checkFalsy: true }).isISO8601(),
    query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
    query('skip').optional().isInt({ min: 0 }).toInt(),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const data = await getBudgetOverview({
      type: req.query.type,
      startDate: req.query.startDate,
      endDate: req.query.endDate,
      limit: req.query.limit,
      skip: req.query.skip,
    });

    res.json({ success: true, data });
  })
);

// POST /api/budget/initialize - One-time initial opening balance setup
router.post(
  '/initialize',
  verifyToken,
  requireBudgetAccess,
  enforceIdempotency({ cleanupOnServerError: false }),
  [
    body('openingBalance').isFloat({ min: 0, max: 100000000 }).withMessage('Valid opening balance is required'),
    body('reason').optional({ nullable: true }).isString().trim().isLength({ max: 500 }),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const result = await initializeBudget({
      amountRupees: req.body.openingBalance,
      reason: req.body.reason,
      actorId: req.user._id || req.user.id,
      actorName: actorName(req.user),
    });

    res.status(201).json({
      success: true,
      message: 'Initial club budget configured',
      data: result,
    });
  })
);

// POST /api/budget/adjustments - Manual credit or debit adjustment with mandatory reason
router.post(
  '/adjustments',
  verifyToken,
  requireBudgetAccess,
  enforceIdempotency({ cleanupOnServerError: false }),
  [
    body('direction').isIn(['credit', 'debit']).withMessage('Direction must be credit or debit'),
    body('amount').isFloat({ gt: 0, max: 100000000 }).withMessage('Amount must be greater than zero'),
    body('reason').isString().trim().isLength({ min: 3, max: 500 }).withMessage('Reason is required (3-500 characters)'),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const result = await recordManualAdjustment({
      direction: req.body.direction,
      amountRupees: req.body.amount,
      reason: req.body.reason,
      actorId: req.user._id || req.user.id,
      actorName: actorName(req.user),
    });

    res.status(201).json({
      success: true,
      message: 'Budget adjustment recorded',
      data: result,
    });
  })
);

module.exports = router;
