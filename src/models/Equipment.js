const mongoose = require('mongoose');

const checkoutSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  quantity: { type: Number, required: true, min: 1 },
  checkoutDate: { type: Date, default: Date.now, required: true },
  expectedReturnDate: { type: Date }, // Optional - if null, item may never return (e.g., for projects)
  actualReturnDate: { type: Date },
  checkoutNotes: { type: String, maxlength: 1000 },
  returnNotes: { type: String, maxlength: 1000 },
  status: {
    type: String,
    enum: ['requested', 'approved', 'checked_out', 'returned', 'overdue', 'rejected', 'lost', 'project_use'],
    default: 'checked_out',
  },
  returnCondition: { type: String, enum: ['new', 'good', 'needs_repair', 'damaged'] },
  safetyAcknowledged: { type: Boolean, default: false },
  safetyAcknowledgedAt: { type: Date },
  approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  approvedAt: { type: Date },
  rejectedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  rejectedAt: { type: Date },
  rejectionReason: { type: String, maxlength: 500, trim: true },
  extensionRequest: {
    requestedDueDate: { type: Date },
    reason: { type: String, maxlength: 500, trim: true },
    status: { type: String, enum: ['none', 'pending', 'approved', 'rejected'], default: 'none' },
    requestedAt: { type: Date },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: { type: Date },
    reviewNotes: { type: String, maxlength: 500, trim: true },
  },
  damageLossReport: {
    type: { type: String, enum: ['damaged', 'lost'] },
    reason: { type: String, maxlength: 1000, trim: true },
    incidentDate: { type: Date },
    reportedAt: { type: Date },
    recoveryAction: { type: String, maxlength: 500, trim: true },
    reportedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  overdueReminderSentAt: { type: Date },
  overdueReminderCount: { type: Number, default: 0, min: 0 },
  // Project association - if item is for a project, it may never return
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project' },
  projectName: { type: String, maxlength: 255, trim: true }, // Snapshot for historical records
  // Urgent checkout fields
  isUrgent: { type: Boolean, default: false },
  requestedQuantity: { type: Number, min: 1 },
  fulfilledQuantity: { type: Number, min: 0 },
  overdrawnQuantity: { type: Number, min: 0, default: 0 },
  userNameSnapshot: { type: String, maxlength: 255, trim: true },
  // Checkout metadata
  checkedOutBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, // Admin/inventory manager who processed checkout
  returnedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }, // Admin/inventory manager who processed return
  idempotencyKey: { type: String, maxlength: 128, trim: true },
});

const equipmentSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, maxlength: 255, trim: true },
    description: { type: String, maxlength: 2000, trim: true },
    categoryId: { type: mongoose.Schema.Types.ObjectId, ref: 'EquipmentCategory', required: true },
    modelNumber: { type: String, maxlength: 100, trim: true },
    serialNumber: { type: String, maxlength: 100, unique: true, sparse: true, trim: true },
    manufacturer: { type: String, maxlength: 100, trim: true },
    purchaseDate: { type: Date },
    purchasePrice: { type: Number, min: 0 },
    unitValue: { type: Number, min: 0 },
    condition: {
      type: String,
      enum: ['new', 'good', 'needs_repair', 'damaged', 'decommissioned'],
      default: 'good',
    },
    safetyTag: {
      type: String,
      enum: ['none', 'lithium', 'high_voltage', 'chemical'],
      default: 'none',
    },
    safetyTags: {
      type: [{ type: String, enum: ['lithium', 'high_voltage', 'chemical'] }],
      default: [],
    },
    currentQuantity: { type: Number, required: true, default: 0, min: 0 },
    minQuantity: { type: Number, default: 0, min: 0 },
    maxQuantity: { type: Number, min: 0 },
    location: { type: String, maxlength: 255, trim: true },
    status: { type: String, enum: ['available', 'low_stock', 'out_of_stock', 'maintenance', 'retired'], default: 'available' },
    imageUrl: { type: String, maxlength: 500, trim: true },
    specifications: { type: Object },
    maintenanceSchedule: { type: String, maxlength: 1000, trim: true },
    lastMaintenanceDate: { type: Date },
    nextMaintenanceDate: { type: Date },
    checkouts: [checkoutSchema],
  },
  { timestamps: { createdAt: 'createdAt', updatedAt: 'updatedAt' } }
);

equipmentSchema.index({ createdAt: -1 });
equipmentSchema.index({ condition: 1, status: 1, createdAt: -1 });
equipmentSchema.index({ categoryId: 1, status: 1 });
equipmentSchema.index({ 'checkouts._id': 1 });
equipmentSchema.index({ 'checkouts.userId': 1, 'checkouts.status': 1 });
equipmentSchema.index({ 'checkouts.projectId': 1, 'checkouts.status': 1 });
equipmentSchema.index({ 'checkouts.status': 1, 'checkouts.checkoutDate': -1 });

module.exports = mongoose.model('Equipment', equipmentSchema);


