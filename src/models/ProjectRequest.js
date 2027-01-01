const mongoose = require('mongoose');

const stageDecisionSchema = new mongoose.Schema(
  {
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
    decidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    decidedByName: { type: String, maxlength: 200, trim: true },
    role: { type: String, maxlength: 60, trim: true },
    decidedAt: { type: Date },
    reason: { type: String, maxlength: 1000, trim: true },
  },
  { _id: false }
);

const projectRequestSchema = new mongoose.Schema(
  {
    requestType: {
      type: String,
      enum: ['project', 'startup'],
      required: true,
      default: 'project',
      index: true,
    },
    title: { type: String, required: true, maxlength: 255, trim: true, index: true },
    description: { type: String, required: true, maxlength: 5000 },
    category: { type: String, maxlength: 100, trim: true },
    projectStatus: { type: String, enum: ['upcoming', 'ongoing', 'completed', 'on_hold'], default: 'upcoming' },
    priority: { type: String, enum: ['low', 'medium', 'high', 'critical'], default: 'medium' },
    difficulty: { type: String, enum: ['beginner', 'intermediate', 'advanced', 'expert'], default: 'intermediate' },
    budget: { type: Number, min: 0 },
    estimatedHours: { type: Number, min: 1 },
    teamLeaderId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    imageUrl: { type: String, maxlength: 500, trim: true },
    videoUrl: { type: String, maxlength: 500, trim: true },
    githubUrl: { type: String, maxlength: 500, trim: true },
    documentationUrl: { type: String, maxlength: 500, trim: true },
    achievements: [{ type: String, maxlength: 500, trim: true }],
    tags: [{ type: String, maxlength: 50, trim: true }],
    projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project' },
    objectives: [{ type: String, maxlength: 500 }],
    expectedOutcomes: [{ type: String, maxlength: 500 }],
    teamSize: { type: Number, required: true, min: 1, max: 20 },
    estimatedDurationMonths: { type: Number, required: true, min: 1, max: 24 },
    budgetEstimate: { type: Number, min: 0 },
    requiredResources: [{ type: String, maxlength: 200 }],
    // Document field - supports both Cloudinary and local file storage
    document: {
      // Cloudinary fields
      secureUrl: { type: String, maxlength: 500 },
      url: { type: String, maxlength: 500 },
      publicId: { type: String, maxlength: 200 },
      public_id: { type: String, maxlength: 200 }, // Alternative naming
      format: { type: String, maxlength: 50 },
      bytes: { type: Number, min: 0 },
      // Local file storage fields
      filename: { type: String, maxlength: 255 },
      originalName: { type: String, maxlength: 255 },
      documentName: { type: String, maxlength: 255 }, // Alternative naming
      path: { type: String, maxlength: 500 },
      mimetype: { type: String, maxlength: 100 },
      size: { type: Number, min: 0 },
      documentSize: { type: Number, min: 0 }, // Alternative naming
      documentFormat: { type: String, maxlength: 50 }, // Alternative naming
      documentUrl: { type: String, maxlength: 500 }, // Alternative naming
      uploadedAt: { type: Date }
    },
    mentorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true },
    status: {
      type: String,
      enum: [
        'pending_project_manager',
        'pending_finance_and_inventory',
        'pending_presidential_approval',
        'approved',
        'rejected',
        'pending',
        'under_review',
        'on_hold',
      ],
      default: 'pending_project_manager',
      index: true,
    },
    currentStage: { type: Number, enum: [1, 2, 3, null], default: 1, index: true },
    approvals: {
      projectManager: { type: stageDecisionSchema, default: () => ({ status: 'pending' }) },
      financeManager: { type: stageDecisionSchema, default: () => ({ status: 'pending' }) },
      inventoryManager: { type: stageDecisionSchema, default: () => ({ status: 'pending' }) },
      labPresident: { type: stageDecisionSchema, default: () => ({ status: 'pending' }) },
      labVicePresident: { type: stageDecisionSchema, default: () => ({ status: 'pending' }) },
    },
    rejection: {
      rejectedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      rejectedByName: { type: String, maxlength: 200, trim: true },
      rejectedByRole: { type: String, maxlength: 60, trim: true },
      stage: { type: Number, enum: [1, 2, 3] },
      reason: { type: String, maxlength: 1000, trim: true },
      rejectedAt: { type: Date },
    },
    approvalHistory: [
      {
        stage: { type: Number, enum: [1, 2, 3], required: true },
        role: { type: String, required: true, maxlength: 60 },
        action: { type: String, enum: ['approved', 'rejected'], required: true },
        decidedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        decidedByName: { type: String, maxlength: 200, trim: true },
        decidedAt: { type: Date, default: Date.now },
        reason: { type: String, maxlength: 1000, trim: true },
      },
    ],
    submittedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    submittedAt: { type: Date, default: Date.now, index: true },
    reviewedAt: { type: Date },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', index: true },
    reviewNotes: { type: String, maxlength: 2000 },
    approvalDate: { type: Date },
    startDate: { type: Date },
    endDate: { type: Date },
    teamMembers: [
      {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        proposedRole: { type: String, required: true, maxlength: 100 },
        skills: [{ type: String, maxlength: 100 }],
        responsibilities: [{ type: String, maxlength: 200 }],
        contribution: { type: String, maxlength: 1000 },
        availabilityHoursPerWeek: { type: Number, min: 1, max: 40 },
      },
    ],
    resources: [
      {
        resourceType: { type: String, enum: ['equipment', 'software', 'funding', 'space', 'other'], required: true },
        description: { type: String, required: true, maxlength: 500 },
        estimatedCost: { type: Number, min: 0 },
        priority: { type: String, enum: ['low', 'medium', 'high', 'critical'], default: 'medium' },
      },
    ],
    bomItems: [
      {
        equipmentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Equipment', required: true },
        itemName: { type: String, required: true, trim: true, maxlength: 255 },
        quantity: { type: Number, required: true, min: 1 },
        availableQuantitySnapshot: { type: Number, min: 0, default: 0 },
        needsProcurement: { type: Boolean, default: false },
        notes: { type: String, trim: true, maxlength: 500, default: '' },
      },
    ],
    // Soft deletion fields
    isDeleted: { type: Boolean, default: false, index: true },
    deletedAt: { type: Date },
    deletedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    
    // Audit trail for tracking all changes
    auditTrail: [
      {
        action: { type: String, required: true, enum: ['created', 'updated', 'stage_approved', 'approved', 'rejected', 'status_changed', 'deleted'] },
        performedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        performedAt: { type: Date, default: Date.now },
        changes: {
          field: { type: String, required: true },
          oldValue: { type: mongoose.Schema.Types.Mixed },
          newValue: { type: mongoose.Schema.Types.Mixed },
        },
        reason: { type: String, maxlength: 500 },
        ipAddress: { type: String },
        userAgent: { type: String },
        metadata: { type: mongoose.Schema.Types.Mixed }
      }
    ],
  },
  { timestamps: { createdAt: 'createdAt', updatedAt: 'updatedAt' } }
);

// Instance method to add audit trail entry
projectRequestSchema.methods.addAuditEntry = function(action, performedBy, changes, reason = null, req = null) {
  const auditEntry = {
    action,
    performedBy,
    performedAt: new Date(),
    changes,
    reason,
    ipAddress: req ? req.ip : null,
    userAgent: req ? req.get('User-Agent') : null,
    metadata: {
      timestamp: new Date().toISOString(),
      version: '1.0'
    }
  };
  
  this.auditTrail.push(auditEntry);
  return this;
};

// Instance method to get audit trail
projectRequestSchema.methods.getAuditTrail = function() {
  return this.auditTrail.sort((a, b) => new Date(b.performedAt) - new Date(a.performedAt));
};

// Instance method to get audit trail by action
projectRequestSchema.methods.getAuditTrailByAction = function(action) {
  return this.auditTrail.filter(entry => entry.action === action);
};

// Instance method to get audit trail by user
projectRequestSchema.methods.getAuditTrailByUser = function(userId) {
  return this.auditTrail.filter(entry => entry.performedBy.toString() === userId.toString());
};

// Static method to get all audit trails (admin only)
projectRequestSchema.statics.getAllAuditTrails = function(limit = 100, skip = 0) {
  return this.find({ 'auditTrail.0': { $exists: true } })
    .select('title auditTrail submittedBy')
    .populate('auditTrail.performedBy', 'firstName lastName email role')
    .populate('submittedBy', 'firstName lastName email')
    .limit(limit)
    .skip(skip)
    .sort({ 'auditTrail.performedAt': -1 });
};

projectRequestSchema.index({ isDeleted: 1, status: 1, createdAt: -1 });
projectRequestSchema.index({ submittedBy: 1, isDeleted: 1, createdAt: -1 });
projectRequestSchema.index({ isDeleted: 1, requestType: 1, createdAt: -1 });

module.exports = mongoose.model('ProjectRequest', projectRequestSchema);


