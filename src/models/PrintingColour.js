const mongoose = require('mongoose');

const printingColourSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 50,
    },
    normalizedName: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      maxlength: 50,
    },
    hexCode: {
      type: String,
      trim: true,
      maxlength: 20,
      default: '',
    },
    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
  },
  { timestamps: true }
);

printingColourSchema.pre('validate', function normalizeColourName(next) {
  if (this.name) {
    this.normalizedName = String(this.name).trim().toLowerCase().replace(/\s+/g, ' ');
    this.name = String(this.name).trim().replace(/\s+/g, ' ');
  }
  next();
});

module.exports = mongoose.model('PrintingColour', printingColourSchema);
