const mongoose = require('mongoose');

const idempotencyRecordSchema = new mongoose.Schema(
  {
    scope: { type: String, required: true, trim: true, maxlength: 256 },
    key: { type: String, required: true, trim: true, maxlength: 128 },
    payloadHash: { type: String, required: true, maxlength: 64 },
    status: { type: String, enum: ['in_progress', 'completed'], default: 'in_progress' },
    responseStatus: { type: Number },
    responseBody: { type: mongoose.Schema.Types.Mixed },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);

idempotencyRecordSchema.index({ scope: 1, key: 1 }, { unique: true });
idempotencyRecordSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('IdempotencyRecord', idempotencyRecordSchema);
