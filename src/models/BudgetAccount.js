const mongoose = require('mongoose');

const budgetAccountSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      required: true,
      unique: true,
      default: 'club_main',
    },
    isInitialized: {
      type: Boolean,
      default: false,
    },
    openingBalancePaise: {
      type: Number,
      required: true,
      default: 0,
      validate: { validator: Number.isInteger, message: 'openingBalancePaise must be an integer' },
    },
    currentBalancePaise: {
      type: Number,
      required: true,
      default: 0,
      validate: { validator: Number.isInteger, message: 'currentBalancePaise must be an integer' },
    },
    totalCreditsPaise: {
      type: Number,
      required: true,
      default: 0,
      validate: { validator: Number.isInteger, message: 'totalCreditsPaise must be an integer' },
    },
    totalDebitsPaise: {
      type: Number,
      required: true,
      default: 0,
      validate: { validator: Number.isInteger, message: 'totalDebitsPaise must be an integer' },
    },
    initializedAt: { type: Date, default: null },
    initializedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    initializedByName: { type: String, trim: true, maxlength: 150, default: '' },
    version: { type: Number, default: 0 },
  },
  { timestamps: true }
);

module.exports = mongoose.model('BudgetAccount', budgetAccountSchema);
