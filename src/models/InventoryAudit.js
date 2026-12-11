const mongoose = require('mongoose');

const auditItemSchema = new mongoose.Schema(
  {
    equipmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Equipment', required: true },
    itemName: { type: String, required: true, trim: true, maxlength: 255 },
    expectedQuantity: { type: Number, required: true, min: 0 },
    countedQuantity: { type: Number, required: true, min: 0 },
    variance: { type: Number, required: true },
    variancePercent: { type: Number, required: true, min: 0 },
    notes: { type: String, trim: true, maxlength: 500, default: '' },
  },
  { _id: false }
);

const inventoryAuditSchema = new mongoose.Schema(
  {
    auditMonth: {
      type: String,
      required: true,
      match: /^\d{4}-\d{2}$/,
      index: true,
    },
    witnessName: { type: String, required: true, trim: true, maxlength: 120 },
    auditedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    auditedByName: { type: String, trim: true, maxlength: 120 },
    items: { type: [auditItemSchema], default: [] },
    totalExpected: { type: Number, required: true, min: 0 },
    totalCounted: { type: Number, required: true, min: 0 },
    overallVariancePercent: { type: Number, required: true, min: 0 },
    targetVariancePercent: { type: Number, default: 3 },
    withinTarget: { type: Boolean, required: true },
    notes: { type: String, trim: true, maxlength: 2000, default: '' },
  },
  { timestamps: true }
);

inventoryAuditSchema.index({ auditMonth: -1, createdAt: -1 });

module.exports = mongoose.model('InventoryAudit', inventoryAuditSchema);
