const mongoose = require('mongoose');

const TRANSACTION_TYPES = [
  'opening_balance',
  'manual_credit',
  'manual_debit',
  'order_payment',
  'order_refund',
  'reimbursement_payout',
  'reimbursement_reversal',
];

const DIRECTIONS = ['credit', 'debit'];

const budgetTransactionSchema = new mongoose.Schema(
  {
    accountKey: {
      type: String,
      required: true,
      default: 'club_main',
      index: true,
    },
    transactionType: {
      type: String,
      required: true,
      enum: TRANSACTION_TYPES,
      index: true,
    },
    direction: {
      type: String,
      required: true,
      enum: DIRECTIONS,
      index: true,
    },
    amountPaise: {
      type: Number,
      required: true,
      min: 1,
      validate: { validator: Number.isInteger, message: 'amountPaise must be a positive integer' },
    },
    previousBalancePaise: {
      type: Number,
      required: true,
      validate: { validator: Number.isInteger, message: 'previousBalancePaise must be an integer' },
    },
    newBalancePaise: {
      type: Number,
      required: true,
      validate: { validator: Number.isInteger, message: 'newBalancePaise must be an integer' },
    },
    description: {
      type: String,
      required: true,
      trim: true,
      maxlength: 500,
    },
    reason: {
      type: String,
      trim: true,
      maxlength: 500,
      default: '',
    },
    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: 200,
    },
    linkedOrderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'FabricationOrder',
      default: null,
      index: true,
    },
    linkedOrderReference: {
      type: String,
      trim: true,
      maxlength: 100,
      default: '',
    },
    linkedPaymentReference: {
      type: String,
      trim: true,
      maxlength: 120,
      default: '',
    },
    linkedReimbursementId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Reimbursement',
      default: null,
      index: true,
    },
    linkedReimbursementRequestId: {
      type: String,
      trim: true,
      maxlength: 100,
      default: '',
    },
    performedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    performedByName: {
      type: String,
      trim: true,
      maxlength: 150,
      default: 'System',
    },
  },
  { timestamps: true }
);

budgetTransactionSchema.index({ createdAt: -1 });
budgetTransactionSchema.index({ transactionType: 1, createdAt: -1 });
budgetTransactionSchema.index(
  { idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } }
);

const BudgetTransaction = mongoose.model('BudgetTransaction', budgetTransactionSchema);
BudgetTransaction.TRANSACTION_TYPES = TRANSACTION_TYPES;
BudgetTransaction.DIRECTIONS = DIRECTIONS;

module.exports = BudgetTransaction;
