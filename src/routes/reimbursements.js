const express = require('express');
const { body, param, query, validationResult } = require('express-validator');
const router = express.Router();
const { verifyToken, requireTeamMember, requireAdminPageAccess } = require('../middleware/auth');
const Reimbursement = require('../models/Reimbursement');
const Project = require('../models/Project');
const Event = require('../models/Event');
const {
  asyncHandler,
  validationErrorHandler,
  notFoundErrorHandler,
  authorizationErrorHandler,
} = require('../middleware/errorHandler');
const { hasFullAdminAccess, hasSubrole } = require('../config/adminPermissions');
const { recordLedgerEntry, toPaise } = require('../services/budgetService');
const { enforceIdempotency } = require('../middleware/idempotency');
const { authenticatedReadLimiter, adminMutationLimiter } = require('../utils/botProtection');

router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  if (req.method === 'GET' || req.method === 'HEAD') {
    return authenticatedReadLimiter(req, res, next);
  }
  return adminMutationLimiter(req, res, next);
});

function generateReimbursementId() {
  const year = new Date().getFullYear();
  const suffix = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `RMB-${year}-${suffix}`;
}

function serializeReimbursement(doc) {
  const obj = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  const createdMs = obj.createdAt ? new Date(obj.createdAt).getTime() : Date.now();
  const closedStatuses = new Set(['paid', 'rejected', 'withdrawn']);
  const endMs = obj.paidDate
    ? new Date(obj.paidDate).getTime()
    : Date.now();
  const daysOpen = Math.max(0, Math.floor((Date.now() - createdMs) / (24 * 60 * 60 * 1000)));
  const daysToClose = obj.paidDate
    ? Math.max(0, Math.floor((endMs - createdMs) / (24 * 60 * 60 * 1000)))
    : null;
  return {
    ...obj,
    daysOpen,
    daysToClose,
    isAgedOver7Days: !closedStatuses.has(obj.status) && daysOpen > 7,
  };
}

// POST /api/reimbursements - Member submits a reimbursement request (mandatory billUrl)
router.post(
  '/',
  verifyToken,
  requireTeamMember,
  enforceIdempotency({ scope: 'reimbursement:create' }),
  [
    body('areaType').optional().isIn(['project', 'event', 'general']),
    body('projectId').optional({ nullable: true, checkFalsy: true }).isMongoId(),
    body('eventId').optional({ nullable: true, checkFalsy: true }).isMongoId(),
    body('amount').isFloat({ min: 1 }).toFloat(),
    body('purchaseDate').isISO8601().toDate(),
    body('description').isString().trim().isLength({ min: 3, max: 2000 }),
    body('billUrl').isString().trim().isURL({ protocols: ['http', 'https'], require_protocol: true }).isLength({ max: 1000 }),
    body('billFileName').optional({ nullable: true }).isString().trim().isLength({ max: 255 }),
    body('remarks').optional({ nullable: true }).isString().trim().isLength({ max: 1000 }),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const amount = Number(req.body.amount);
    const areaType = req.body.projectId
      ? 'project'
      : req.body.eventId
        ? 'event'
        : req.body.areaType || 'general';

    let projectOrEventLabel = '';
    if (req.body.projectId) {
      const project = await Project.findById(req.body.projectId).select('title');
      if (!project) throw notFoundErrorHandler('Project');
      projectOrEventLabel = project.title;
    } else if (req.body.eventId) {
      const event = await Event.findById(req.body.eventId).select('title');
      if (!event) throw notFoundErrorHandler('Event');
      projectOrEventLabel = event.title;
    }

    const memberName = [req.user.firstName, req.user.lastName].filter(Boolean).join(' ').trim() || req.user.email || 'Member';
    const created = await Reimbursement.create({
      requestId: generateReimbursementId(),
      memberId: req.user.id,
      memberName,
      areaType,
      projectId: req.body.projectId || undefined,
      eventId: req.body.eventId || undefined,
      projectOrEventLabel,
      amount,
      purchaseDate: new Date(req.body.purchaseDate),
      description: req.body.description,
      billUrl: req.body.billUrl,
      billFileName: req.body.billFileName || '',
      status: 'submitted',
      requiresManagerApproval: amount > 2000,
      remarks: req.body.remarks || '',
      auditTrail: [
        {
          action: 'submitted',
          performedBy: req.user.id,
          performedByName: memberName,
          notes: `Submitted reimbursement for ₹${amount}`,
        },
      ],
    });

    res.status(201).json({
      success: true,
      message: 'Reimbursement request submitted',
      data: { item: serializeReimbursement(created) },
    });
  })
);

// GET /api/reimbursements/my - Member views ONLY their own reimbursements
router.get(
  '/my',
  verifyToken,
  requireTeamMember,
  [
    query('status').optional().isIn(['submitted', 'manager_approved', 'finance_approved', 'paid', 'rejected', 'withdrawn']),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const filter = { memberId: req.user.id };
    if (req.query.status) filter.status = req.query.status;

    const rows = await Reimbursement.find(filter).sort({ createdAt: -1 });
    res.json({
      success: true,
      data: { items: rows.map(serializeReimbursement) },
    });
  })
);

// PUT /api/reimbursements/:id - Member edits (only while submitted) or resubmits (while rejected) their own request
router.put(
  '/:id',
  verifyToken,
  requireTeamMember,
  [
    param('id').isMongoId(),
    body('amount').optional().isFloat({ min: 1 }).toFloat(),
    body('purchaseDate').optional().isISO8601().toDate(),
    body('description').optional().isString().trim().isLength({ min: 3, max: 2000 }),
    body('billUrl').optional().isString().trim().isURL({ protocols: ['http', 'https'], require_protocol: true }).isLength({ max: 1000 }),
    body('billFileName').optional({ nullable: true }).isString().trim().isLength({ max: 255 }),
    body('resubmit').optional().isBoolean().toBoolean(),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const item = await Reimbursement.findById(req.params.id);
    if (!item) throw notFoundErrorHandler('Reimbursement');
    if (String(item.memberId) !== String(req.user.id)) {
      throw authorizationErrorHandler('Access denied. You can only modify your own reimbursement requests.');
    }

    if (item.status !== 'submitted' && !(item.status === 'rejected' && req.body.resubmit)) {
      return res.status(400).json({
        success: false,
        message: 'Reimbursements can only be edited while Submitted (or resubmitted when Rejected).',
      });
    }

    if (req.body.amount !== undefined) {
      item.amount = Number(req.body.amount);
      item.requiresManagerApproval = item.amount > 2000;
    }
    if (req.body.purchaseDate !== undefined) item.purchaseDate = new Date(req.body.purchaseDate);
    if (req.body.description !== undefined) item.description = req.body.description;
    if (req.body.billUrl !== undefined) item.billUrl = req.body.billUrl;
    if (req.body.billFileName !== undefined) item.billFileName = req.body.billFileName;

    const wasRejected = item.status === 'rejected';
    if (wasRejected) {
      item.status = 'submitted';
      item.rejectionReason = '';
      item.rejectedBy = undefined;
      item.rejectedAt = undefined;
      item.approver1 = undefined;
      item.approver2 = undefined;
    }

    const memberName = [req.user.firstName, req.user.lastName].filter(Boolean).join(' ').trim() || req.user.email || 'Member';
    item.auditTrail.push({
      action: wasRejected ? 'resubmitted' : 'updated',
      performedBy: req.user.id,
      performedByName: memberName,
      notes: wasRejected ? 'Resubmitted after rejection' : 'Updated reimbursement details',
    });

    await item.save();
    res.json({
      success: true,
      message: wasRejected ? 'Reimbursement resubmitted' : 'Reimbursement updated',
      data: { item: serializeReimbursement(item) },
    });
  })
);

// POST /api/reimbursements/:id/withdraw - Member withdraws own request only while Submitted
router.post(
  '/:id/withdraw',
  verifyToken,
  requireTeamMember,
  [param('id').isMongoId()],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const item = await Reimbursement.findById(req.params.id);
    if (!item) throw notFoundErrorHandler('Reimbursement');
    if (String(item.memberId) !== String(req.user.id)) {
      throw authorizationErrorHandler('Access denied. You can only withdraw your own reimbursement requests.');
    }
    if (item.status !== 'submitted') {
      return res.status(400).json({
        success: false,
        message: 'Reimbursements can only be withdrawn while in Submitted status.',
      });
    }

    const memberName = [req.user.firstName, req.user.lastName].filter(Boolean).join(' ').trim() || req.user.email || 'Member';
    item.status = 'withdrawn';
    item.auditTrail.push({
      action: 'withdrawn',
      performedBy: req.user.id,
      performedByName: memberName,
      notes: 'Withdrawn by member',
    });
    await item.save();

    res.json({ success: true, message: 'Reimbursement withdrawn', data: { item: serializeReimbursement(item) } });
  })
);

// GET /api/reimbursements - Admin view (Finance Manager & full admin see all; area managers see only their area)
router.get(
  '/',
  verifyToken,
  requireAdminPageAccess('reimbursements'),
  [query('status').optional().isIn(['submitted', 'manager_approved', 'finance_approved', 'paid', 'rejected', 'withdrawn'])],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const isFull = hasFullAdminAccess(req.user);
    const isFinMgr = hasSubrole(req.user, 'finance_manager');
    const isProjMgr = hasSubrole(req.user, 'project_manager');
    const isEvtMgr = hasSubrole(req.user, 'event_manager');

    const filter = {};
    if (req.query.status) filter.status = req.query.status;

    if (!isFull && !isFinMgr) {
      const allowedAreas = [];
      if (isProjMgr) allowedAreas.push('project');
      if (isEvtMgr) allowedAreas.push('event');
      if (allowedAreas.length === 0) {
        throw authorizationErrorHandler('Access denied.');
      }
      filter.areaType = { $in: allowedAreas };
    }

    const rows = await Reimbursement.find(filter).sort({ createdAt: -1 });
    res.json({
      success: true,
      data: { items: rows.map(serializeReimbursement) },
    });
  })
);

// POST /api/reimbursements/:id/approve - Threshold-based approval with self-approval & mandatory bill checks
router.post(
  '/:id/approve',
  verifyToken,
  requireAdminPageAccess('reimbursements'),
  [param('id').isMongoId(), body('notes').optional().isString().trim().isLength({ max: 500 })],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const item = await Reimbursement.findById(req.params.id);
    if (!item) throw notFoundErrorHandler('Reimbursement');

    // Nobody can approve their own reimbursement
    if (String(item.memberId) === String(req.user.id)) {
      throw authorizationErrorHandler('Self-approval is not allowed. You cannot approve your own reimbursement request.');
    }

    // No bill means no approval
    if (!item.billUrl || !String(item.billUrl).trim()) {
      return res.status(400).json({
        success: false,
        message: 'Approval blocked: a valid bill upload is mandatory.',
      });
    }

    const isFull = hasFullAdminAccess(req.user);
    const isFinMgr = hasSubrole(req.user, 'finance_manager');
    const isProjMgr = hasSubrole(req.user, 'project_manager');
    const isEvtMgr = hasSubrole(req.user, 'event_manager');
    const actorName = [req.user.firstName, req.user.lastName].filter(Boolean).join(' ').trim() || req.user.email || 'Manager';

    if (item.amount <= 2000) {
      // Up to ₹2,000: Finance Manager (or full admin) approval only
      if (!isFinMgr && !isFull) {
        throw authorizationErrorHandler('Requests up to ₹2,000 require Finance Manager approval.');
      }
      if (item.status !== 'submitted') {
        return res.status(400).json({ success: false, message: 'Reimbursement is not awaiting approval' });
      }
      item.approver1 = {
        userId: req.user.id,
        name: actorName,
        role: isFinMgr ? 'finance_manager' : 'admin',
        approvedAt: new Date(),
        notes: req.body.notes || '',
      };
      item.status = 'finance_approved';
      item.auditTrail.push({
        action: 'finance_approved',
        performedBy: req.user.id,
        performedByName: actorName,
        notes: req.body.notes || 'Finance approved (<= ₹2,000)',
      });
    } else {
      // Above ₹2,000: Relevant area Manager approves first, followed by Finance Manager
      if (item.status === 'submitted') {
        const canApproveArea =
          isFull ||
          (item.areaType === 'project' && isProjMgr) ||
          (item.areaType === 'event' && isEvtMgr) ||
          (item.areaType === 'general' && (isProjMgr || isEvtMgr || isFinMgr));

        if (!canApproveArea) {
          throw authorizationErrorHandler('Requests above ₹2,000 must be approved by the relevant area Manager first.');
        }

        item.approver1 = {
          userId: req.user.id,
          name: actorName,
          role: isProjMgr ? 'project_manager' : isEvtMgr ? 'event_manager' : 'admin',
          approvedAt: new Date(),
          notes: req.body.notes || '',
        };
        item.status = 'manager_approved';
        item.auditTrail.push({
          action: 'manager_approved',
          performedBy: req.user.id,
          performedByName: actorName,
          notes: req.body.notes || 'Area Manager approved (> ₹2,000)',
        });
      } else if (item.status === 'manager_approved') {
        if (!isFinMgr && !isFull) {
          throw authorizationErrorHandler('Second-stage approval requires Finance Manager.');
        }
        item.approver2 = {
          userId: req.user.id,
          name: actorName,
          role: isFinMgr ? 'finance_manager' : 'admin',
          approvedAt: new Date(),
          notes: req.body.notes || '',
        };
        item.status = 'finance_approved';
        item.auditTrail.push({
          action: 'finance_approved',
          performedBy: req.user.id,
          performedByName: actorName,
          notes: req.body.notes || 'Finance Manager approved (> ₹2,000)',
        });
      } else {
        return res.status(400).json({ success: false, message: 'Reimbursement is not in an approvable state' });
      }
    }

    await item.save();
    res.json({ success: true, message: 'Reimbursement approved', data: { item: serializeReimbursement(item) } });
  })
);

// POST /api/reimbursements/:id/reject - Reject reimbursement with mandatory reason
router.post(
  '/:id/reject',
  verifyToken,
  requireAdminPageAccess('reimbursements'),
  [param('id').isMongoId(), body('reason').isString().trim().isLength({ min: 3, max: 1000 })],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    const item = await Reimbursement.findById(req.params.id);
    if (!item) throw notFoundErrorHandler('Reimbursement');
    if (String(item.memberId) === String(req.user.id)) {
      throw authorizationErrorHandler('You cannot reject your own reimbursement request.');
    }
    if (['paid', 'rejected', 'withdrawn'].includes(item.status)) {
      return res.status(400).json({ success: false, message: 'Reimbursement is already finalized' });
    }

    const isFull = hasFullAdminAccess(req.user);
    const isFinMgr = hasSubrole(req.user, 'finance_manager');
    const isProjMgr = hasSubrole(req.user, 'project_manager');
    const isEvtMgr = hasSubrole(req.user, 'event_manager');
    const canReject =
      isFull ||
      isFinMgr ||
      (item.areaType === 'project' && isProjMgr) ||
      (item.areaType === 'event' && isEvtMgr);

    if (!canReject) {
      throw authorizationErrorHandler('Access denied for this reimbursement area.');
    }

    const actorName = [req.user.firstName, req.user.lastName].filter(Boolean).join(' ').trim() || req.user.email || 'Manager';
    item.status = 'rejected';
    item.rejectedBy = req.user.id;
    item.rejectedByName = actorName;
    item.rejectedAt = new Date();
    item.rejectionReason = req.body.reason;
    item.remarks = req.body.reason;
    item.auditTrail.push({
      action: 'rejected',
      performedBy: req.user.id,
      performedByName: actorName,
      notes: req.body.reason,
    });

    await item.save();
    res.json({ success: true, message: 'Reimbursement rejected', data: { item: serializeReimbursement(item) } });
  })
);

// POST /api/reimbursements/:id/pay - Only Finance Manager (or full admin) can mark Paid with paidDate & paymentReference
router.post(
  '/:id/pay',
  verifyToken,
  requireAdminPageAccess('reimbursements'),
  [
    param('id').isMongoId(),
    body('paidDate').isISO8601().toDate(),
    body('paymentReference').isString().trim().isLength({ min: 2, max: 120 }),
    body('remarks').optional().isString().trim().isLength({ max: 1000 }),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    if (!hasSubrole(req.user, 'finance_manager') && !hasFullAdminAccess(req.user)) {
      throw authorizationErrorHandler('Only Finance Manager or full admin can mark reimbursements as Paid.');
    }

    const item = await Reimbursement.findById(req.params.id);
    if (!item) throw notFoundErrorHandler('Reimbursement');
    if (item.status === 'paid') {
      return res.json({
        success: true,
        message: 'Reimbursement already marked as Paid',
        data: { item: serializeReimbursement(item), budgetDuplicate: true },
      });
    }
    if (item.status !== 'finance_approved') {
      return res.status(400).json({ success: false, message: 'Reimbursement must be Finance Approved before marking Paid' });
    }

    const actorName = [req.user.firstName, req.user.lastName].filter(Boolean).join(' ').trim() || req.user.email || 'Finance Manager';
    const budgetResult = await recordLedgerEntry({
      transactionType: 'reimbursement_payout',
      direction: 'debit',
      amountPaise: toPaise(item.amount),
      description: `Reimbursement payout ${item.requestId} (${item.memberName})`,
      reason: req.body.remarks || `Reimbursement paid (${req.body.paymentReference})`,
      idempotencyKey: `reimbursement_payout:${item._id}`,
      linkedReimbursementId: item._id,
      linkedReimbursementRequestId: item.requestId,
      linkedPaymentReference: req.body.paymentReference,
      performedBy: req.user.id,
      performedByName: actorName,
      allowNegative: false,
    });

    item.status = 'paid';
    item.paidDate = new Date(req.body.paidDate);
    item.paymentReference = req.body.paymentReference;
    item.paidBy = req.user.id;
    item.paidByName = actorName;
    if (req.body.remarks) item.remarks = req.body.remarks;
    item.auditTrail.push({
      action: 'paid',
      performedBy: req.user.id,
      performedByName: actorName,
      notes: `Paid ref: ${req.body.paymentReference}`,
    });

    await item.save();
    res.json({
      success: true,
      message: 'Reimbursement marked as Paid',
      data: { item: serializeReimbursement(item), budgetTransaction: budgetResult.transaction },
    });
  })
);

// POST /api/reimbursements/:id/reverse - Reverse a paid reimbursement via linked credit adjustment
router.post(
  '/:id/reverse',
  verifyToken,
  requireAdminPageAccess('reimbursements'),
  [
    param('id').isMongoId(),
    body('reason').isString().trim().isLength({ min: 3, max: 500 }),
  ],
  asyncHandler(async (req, res) => {
    const errors = validationResult(req);
    if (!errors.isEmpty()) throw validationErrorHandler(errors);

    if (!hasSubrole(req.user, 'finance_manager') && !hasFullAdminAccess(req.user)) {
      throw authorizationErrorHandler('Only Finance Manager or full admin can reverse paid reimbursements.');
    }

    const item = await Reimbursement.findById(req.params.id);
    if (!item) throw notFoundErrorHandler('Reimbursement');
    if (item.status !== 'paid') {
      return res.status(400).json({ success: false, message: 'Only Paid reimbursements can be reversed' });
    }

    const actorName = [req.user.firstName, req.user.lastName].filter(Boolean).join(' ').trim() || req.user.email || 'Finance Manager';
    const budgetResult = await recordLedgerEntry({
      transactionType: 'reimbursement_reversal',
      direction: 'credit',
      amountPaise: toPaise(item.amount),
      description: `Reimbursement reversal ${item.requestId} (${item.memberName})`,
      reason: req.body.reason,
      idempotencyKey: `reimbursement_reversal:${item._id}`,
      linkedReimbursementId: item._id,
      linkedReimbursementRequestId: item.requestId,
      linkedPaymentReference: item.paymentReference || '',
      performedBy: req.user.id,
      performedByName: actorName,
    });

    item.status = 'rejected';
    item.rejectionReason = `Payment reversed: ${req.body.reason}`;
    item.remarks = req.body.reason;
    item.auditTrail.push({
      action: 'rejected',
      performedBy: req.user.id,
      performedByName: actorName,
      notes: `Payment reversed: ${req.body.reason}`,
    });

    await item.save();
    res.json({
      success: true,
      message: 'Reimbursement payment reversed and credited back to budget',
      data: { item: serializeReimbursement(item), budgetTransaction: budgetResult.transaction },
    });
  })
);

// POST /api/reimbursements/:id/ledger-post - Future-compatible stub (no automatic ledger posting)
router.post(
  '/:id/ledger-post',
  verifyToken,
  requireAdminPageAccess('reimbursements'),
  [param('id').isMongoId()],
  asyncHandler(async (req, res) => {
    if (!hasSubrole(req.user, 'finance_manager') && !hasFullAdminAccess(req.user)) {
      throw authorizationErrorHandler('Only Finance Manager or full admin can prepare ledger postings.');
    }
    const item = await Reimbursement.findById(req.params.id);
    if (!item) throw notFoundErrorHandler('Reimbursement');
    return res.status(501).json({
      success: false,
      message: 'Automatic ledger posting is not enabled yet. Structure is prepared for future ledger integration.',
      data: { ledgerPosting: item.ledgerPosting },
    });
  })
);

module.exports = router;
