const mongoose = require('mongoose');

const approvalSlotSchema = new mongoose.Schema(
  {
    approved: { type: Boolean, default: false },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    approvedByName: { type: String, trim: true, maxlength: 120 },
    approvedAt: { type: Date },
    notes: { type: String, trim: true, maxlength: 500, default: '' },
  },
  { _id: false }
);

const decommissionRequestSchema = new mongoose.Schema(
  {
    equipmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Equipment', required: true, index: true },
    itemName: { type: String, required: true, trim: true, maxlength: 255 },
    reason: { type: String, required: true, trim: true, maxlength: 1000 },
    requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    requestedByName: { type: String, trim: true, maxlength: 120 },
    inventoryManagerApproval: { type: approvalSlotSchema, default: () => ({}) },
    financeManagerApproval: { type: approvalSlotSchema, default: () => ({}) },
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected'],
      default: 'pending',
      index: true,
    },
    rejectedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    rejectedAt: { type: Date },
    rejectionReason: { type: String, trim: true, maxlength: 500, default: '' },
    completedAt: { type: Date },
  },
  { timestamps: true }
);

decommissionRequestSchema.index({ equipmentId: 1, status: 1 });

module.exports = mongoose.model('DecommissionRequest', decommissionRequestSchema);
