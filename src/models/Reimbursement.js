const mongoose = require('mongoose');

const reimbursementAuditSchema = new mongoose.Schema(
  {
    action: {
      type: String,
      required: true,
      enum: ['submitted', 'updated', 'withdrawn', 'manager_approved', 'finance_approved', 'paid', 'rejected', 'resubmitted'],
    },
    performedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    performedByName: { type: String, trim: true, maxlength: 120 },
    performedAt: { type: Date, default: Date.now },
    notes: { type: String, trim: true, maxlength: 1000, default: '' },
  },
  { _id: false }
);

const reimbursementSchema = new mongoose.Schema(
  {
    requestId: { type: String, required: true, unique: true, index: true, trim: true },
    memberId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    memberName: { type: String, trim: true, maxlength: 120 },
    areaType: { type: String, enum: ['project', 'event', 'general'], required: true, default: 'project' },
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project', index: true },
    eventId: { type: mongoose.Schema.Types.ObjectId, ref: 'Event', index: true },
    projectOrEventLabel: { type: String, trim: true, maxlength: 255, default: '' },
    amount: { type: Number, required: true, min: 1 },
    purchaseDate: { type: Date, required: true },
    description: { type: String, required: true, trim: true, maxlength: 2000 },
    billUrl: { type: String, required: true, trim: true, maxlength: 1000 },
    billFileName: { type: String, trim: true, maxlength: 255, default: '' },
    status: {
      type: String,
      enum: ['submitted', 'manager_approved', 'finance_approved', 'paid', 'rejected', 'withdrawn'],
      default: 'submitted',
      index: true,
    },
    requiresManagerApproval: { type: Boolean, default: false },
    approver1: {
      userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      name: { type: String, trim: true, maxlength: 120 },
      role: { type: String, trim: true, maxlength: 80 },
      approvedAt: { type: Date },
      notes: { type: String, trim: true, maxlength: 500 },
    },
    approver2: {
      userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      name: { type: String, trim: true, maxlength: 120 },
      role: { type: String, trim: true, maxlength: 80 },
      approvedAt: { type: Date },
      notes: { type: String, trim: true, maxlength: 500 },
    },
    rejectedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    rejectedByName: { type: String, trim: true, maxlength: 120 },
    rejectedAt: { type: Date },
    rejectionReason: { type: String, trim: true, maxlength: 1000, default: '' },
    paidDate: { type: Date },
    paymentReference: { type: String, trim: true, maxlength: 120, default: '' },
    paidBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    paidByName: { type: String, trim: true, maxlength: 120 },
    remarks: { type: String, trim: true, maxlength: 1000, default: '' },
    // Future-compatible structure for manual Post to Ledger action (no automatic ledger posting)
    ledgerPosting: {
      status: { type: String, enum: ['not_posted', 'ready', 'posted'], default: 'not_posted' },
      ledgerEntryId: { type: String, trim: true, maxlength: 120, default: '' },
      notes: { type: String, trim: true, maxlength: 500, default: '' },
    },
    auditTrail: { type: [reimbursementAuditSchema], default: [] },
  },
  { timestamps: true }
);

reimbursementSchema.index({ memberId: 1, status: 1, createdAt: -1 });
reimbursementSchema.index({ status: 1, createdAt: 1 });

module.exports = mongoose.model('Reimbursement', reimbursementSchema);
