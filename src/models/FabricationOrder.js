const mongoose = require('mongoose');

const ORDER_STATUSES = [
  'Pending Review',
  'Awaiting Payment',
  'Payment Received',
  'Processing',
  'Completed',
  'Rejected',
  'Cancelled',
];

const SERVICE_TYPES = ['3d_printing', 'laser_engraving', 'doom_special'];

const filamentUsageEntrySchema = new mongoose.Schema(
  {
    colour: { type: String, required: true, trim: true, maxlength: 50 },
    grams: { type: Number, required: true, min: 0, max: 100000 },
  },
  { _id: false }
);

const auditEntrySchema = new mongoose.Schema(
  {
    action: { type: String, required: true, trim: true, maxlength: 100 },
    fromStatus: { type: String, trim: true, maxlength: 50 },
    toStatus: { type: String, trim: true, maxlength: 50 },
    note: { type: String, trim: true, maxlength: 500 },
    quotedAmount: { type: Number, min: 0 },
    changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    changedByName: { type: String, trim: true, maxlength: 150 },
    changedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const pricingBreakdownSchema = new mongoose.Schema(
  {
    baseCharge: { type: Number, default: 0 },
    weightCharge: { type: Number, default: 0 },
    timeCharge: { type: Number, default: 0 },
    colourCharge: { type: Number, default: 0 },
    fixedCharge: { type: Number, default: 0 },
    totalMinutes: { type: Number, default: 0 },
    freeMinutes: { type: Number, default: 60 },
    billableMinutes: { type: Number, default: 0 },
    total: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const deliveryDateHistorySchema = new mongoose.Schema(
  {
    previousDate: { type: Date, default: null },
    newDate: { type: Date, required: true },
    reason: { type: String, trim: true, maxlength: 500, default: '' },
    changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    changedByName: { type: String, trim: true, maxlength: 150 },
    changedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const orderPaymentSchema = new mongoose.Schema(
  {
    type: { type: String, enum: ['payment', 'refund'], default: 'payment' },
    amount: { type: Number, required: true, min: 0.01 },
    amountPaise: { type: Number, required: true, min: 1 },
    paymentReference: { type: String, trim: true, maxlength: 120, default: '' },
    note: { type: String, trim: true, maxlength: 500, default: '' },
    recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    recordedByName: { type: String, trim: true, maxlength: 150 },
    recordedAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

const engravingItemSchema = new mongoose.Schema(
  {
    imageUrl: { type: String, required: true, trim: true, maxlength: 1000 },
    fileName: { type: String, required: true, trim: true, maxlength: 255 },
    quantity: { type: Number, required: true, min: 1, max: 1000 },
    unitPrice: { type: Number, required: true, default: 80 },
    lineTotal: { type: Number, required: true, min: 80 },
  },
  { _id: false }
);

const fabricationOrderSchema = new mongoose.Schema(
  {
    orderReference: { type: String, required: true, unique: true, index: true, trim: true },
    trackingTokenHash: { type: String, required: true, unique: true, index: true, select: false },
    trackingTokenEncrypted: { type: String, select: false },

    customerName: { type: String, required: true, trim: true, maxlength: 120 },
    customerPhone: { type: String, required: true, trim: true, maxlength: 20 },
    customerEmail: { type: String, lowercase: true, trim: true, maxlength: 254, default: '' },

    serviceType: { type: String, required: true, enum: SERVICE_TYPES, index: true },
    modelName: { type: String, trim: true, maxlength: 200, default: '' },
    modelUrl: { type: String, trim: true, maxlength: 1000, default: '' },
    sizingMode: { type: String, enum: ['default', 'custom'], default: 'default' },
    modelHeightCm: { type: Number, min: 0.1, max: 25 },
    quantity: { type: Number, min: 1, max: 100, default: 1 },
    estimatedPrepTime: { type: String, trim: true, maxlength: 100, default: '' },
    engravingDimensions: { type: String, trim: true, maxlength: 120 },
    engravingImages: { type: [engravingItemSchema], default: [] },
    totalEngravingQuantity: { type: Number, min: 0, default: 0 },

    colourCount: { type: Number, min: 1, max: 20, default: 1 },
    selectedColours: [{ type: String, trim: true, maxlength: 50 }],
    filamentUsageByColour: { type: [filamentUsageEntrySchema], default: [] },
    totalFilamentUsedGrams: { type: Number, min: 0, default: null },
    filamentUsageRecordedAt: { type: Date, default: null },
    filamentUsageRecordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    filamentUsageRecordedByName: { type: String, trim: true, maxlength: 150, default: '' },
    additionalInstructions: { type: String, trim: true, maxlength: 2000 },
    modelNotes: { type: String, trim: true, maxlength: 2000 },

    estimatedWeightGrams: { type: Number, min: 0.1, max: 100000 },
    estimatedPrintHours: { type: Number, min: 0, max: 1000 },
    estimatedPrintTimeHours: { type: Number, min: 0, max: 1000 },
    estimatedPrintTimeMinutes: { type: Number, min: 0, max: 59 },
    estimatedTotalPrintMinutes: { type: Number, min: 0, max: 60000 },
    quotedAmount: { type: Number, min: 0 },
    pricingBreakdown: { type: pricingBreakdownSchema },
    quotedAt: { type: Date },
    quotedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },

    paymentStatus: { type: String, enum: ['unpaid', 'partial', 'paid', 'refunded'], default: 'unpaid', index: true },
    paidAmountPaise: { type: Number, min: 0, default: 0 },
    refundedAmountPaise: { type: Number, min: 0, default: 0 },
    payments: { type: [orderPaymentSchema], default: [] },
    paymentConfirmedAt: { type: Date },
    paymentConfirmedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    paymentReference: { type: String, trim: true, maxlength: 120 },
    estimatedDeliveryDate: { type: Date },
    deliveryDateHistory: { type: [deliveryDateHistorySchema], default: [] },

    status: { type: String, enum: ORDER_STATUSES, default: 'Pending Review', index: true },
    statusReason: { type: String, trim: true, maxlength: 500 },
    internalNotes: { type: String, trim: true, maxlength: 2000 },
    completedAt: { type: Date },

    isDeleted: { type: Boolean, default: false, index: true },
    deletedAt: { type: Date, default: null },
    deletedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    deletedByName: { type: String, trim: true, maxlength: 150, default: '' },
    deleteReason: { type: String, trim: true, maxlength: 500, default: '' },

    auditHistory: [auditEntrySchema],
  },
  { timestamps: true, strict: 'throw' }
);

fabricationOrderSchema.index({ createdAt: -1 });
fabricationOrderSchema.index({ status: 1, createdAt: -1 });
fabricationOrderSchema.index({ isDeleted: 1, serviceType: 1, createdAt: -1 });
fabricationOrderSchema.index({ isDeleted: 1, status: 1, createdAt: -1 });
fabricationOrderSchema.index({ isDeleted: 1, paymentStatus: 1, status: 1, createdAt: 1 });
fabricationOrderSchema.index({ customerEmail: 1, createdAt: -1 });

const FabricationOrder = mongoose.model('FabricationOrder', fabricationOrderSchema);
FabricationOrder.ORDER_STATUSES = ORDER_STATUSES;
FabricationOrder.SERVICE_TYPES = SERVICE_TYPES;

module.exports = FabricationOrder;
