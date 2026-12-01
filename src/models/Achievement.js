const mongoose = require('mongoose');

const achievementSchema = new mongoose.Schema({
  competitionName: { type: String, required: true, trim: true, maxlength: 200 },
  award: { type: String, required: true, trim: true, maxlength: 200 },
  date: { type: Date, required: true },
  organizer: { type: String, trim: true, maxlength: 200 },
  location: { type: String, trim: true, maxlength: 200 },
  description: { type: String, trim: true, maxlength: 5000 },
  projectId: { type: mongoose.Schema.Types.ObjectId, ref: 'Project' },
  teamMembers: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
  images: [{ type: String, trim: true, maxlength: 1000 }],
  proofUrl: { type: String, trim: true, maxlength: 1000 },
  isPublished: { type: Boolean, default: false },
}, { timestamps: true, strict: 'throw' });

achievementSchema.index({ isPublished: 1, date: -1 });

module.exports = mongoose.model('Achievement', achievementSchema);