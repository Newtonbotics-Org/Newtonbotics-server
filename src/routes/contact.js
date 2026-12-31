const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const ContactSubmission = require('../models/ContactSubmission');
const { verifyToken, requireAdminPageAccess } = require('../middleware/auth');
const { sendContactAcknowledgement, sendContactNotificationToAdmin } = require('../services/emailService');
const { requireTurnstile } = require('../utils/turnstile');
const { contactSubmitLimiter, rejectHoneypot, createDuplicateGuard } = require('../utils/botProtection');
const logger = require('../utils/logger');

const contactDuplicateGuard = createDuplicateGuard({
  ttlMs: 5 * 60 * 1000,
  keyBuilder: (req) => {
    const body = req.body;
    if (!body || typeof body !== 'object') return null;
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!email || !subject || !message) return null;
    return `contact:${email}:${subject}:${message}`;
  },
});

const VALID_CONTACT_STATUSES = new Set(['new', 'in_progress', 'resolved', 'closed']);
const VALID_CONTACT_PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);

// GET /api/contact - Public route metadata
router.get('/', (_req, res) => {
  res.json({
    success: true,
    message: 'Contact route',
    data: {
      endpoints: [
        'POST /api/contact/submit - Submit contact form'
      ]
    }
  });
});

// POST /api/contact/submit - Submit contact form
router.post(
  '/submit',
  contactSubmitLimiter,
  rejectHoneypot(),
  requireTurnstile(),
  contactDuplicateGuard,
  async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const { name, email, subject, message, phone, category } = body;

    // Type and required field validation
    if (
      typeof name !== 'string' ||
      typeof email !== 'string' ||
      typeof subject !== 'string' ||
      typeof message !== 'string' ||
      !name.trim() ||
      !email.trim() ||
      !subject.trim() ||
      !message.trim()
    ) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields: name, email, subject, and message are required'
      });
    }

    if (phone !== undefined && phone !== null && typeof phone !== 'string') {
      return res.status(400).json({ success: false, error: 'Invalid phone format' });
    }
    if (category !== undefined && category !== null && typeof category !== 'string') {
      return res.status(400).json({ success: false, error: 'Invalid category format' });
    }

    const trimmedName = name.trim();
    const trimmedEmail = email.trim().toLowerCase();
    const trimmedSubject = subject.trim();
    const trimmedMessage = message.trim();
    const trimmedPhone = typeof phone === 'string' && phone.trim() ? phone.trim() : undefined;
    const trimmedCategory = typeof category === 'string' && category.trim() ? category.trim() : 'General';

    if (trimmedName.length > 100 || trimmedEmail.length > 254 || trimmedSubject.length > 200) {
      return res.status(400).json({
        success: false,
        error: 'Name, email, or subject exceeds maximum allowed length'
      });
    }
    if (trimmedPhone && trimmedPhone.length > 30) {
      return res.status(400).json({ success: false, error: 'Phone number exceeds maximum allowed length' });
    }
    if (trimmedCategory.length > 100) {
      return res.status(400).json({ success: false, error: 'Category exceeds maximum allowed length' });
    }

    // Email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(trimmedEmail)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid email format'
      });
    }

    // Message length validation
    if (trimmedMessage.length > 1000) {
      return res.status(400).json({
        success: false,
        error: 'Message too long. Maximum 1000 characters allowed.'
      });
    }

    // Check recent DB duplicates within 5 minutes without touching historical records
    if (typeof ContactSubmission.findOne === 'function') {
      const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);
      const recentDuplicate = await ContactSubmission.findOne({
        email: trimmedEmail,
        subject: trimmedSubject,
        message: trimmedMessage,
        createdAt: { $gte: fiveMinutesAgo },
      }).catch(() => null);
      if (recentDuplicate) {
        return res.status(409).json({
          success: false,
          code: 'DUPLICATE_SUBMISSION',
          error: 'Duplicate submission detected. Please wait a few minutes before submitting again.',
          message: 'Duplicate submission detected. Please wait a few minutes before submitting again.',
        });
      }
    }

    // Create contact submission
    const contactSubmission = new ContactSubmission({
      name: trimmedName,
      email: trimmedEmail,
      subject: trimmedSubject,
      message: trimmedMessage,
      phone: trimmedPhone,
      department: trimmedCategory,
      status: 'new',
      priority: 'medium'
    });

    // Save to database
    await contactSubmission.save();

    // Send acknowledgement email to user
    try {
      await sendContactAcknowledgement({ name, email });
      logger.info(`Contact acknowledgement sent to ${email}`);
    } catch (emailError) {
      logger.error('Failed to send contact acknowledgement:', emailError);
      // Don't fail the request if email fails
    }

    // Send notification to robotics club email
    try {
      await sendContactNotificationToAdmin({ 
        subject, 
        name, 
        email, 
        message,
        phone: phone || 'Not provided',
        category: category || 'General'
      });
      logger.info(`Contact notification sent to admin for submission from ${email}`);
    } catch (emailError) {
      logger.error('Failed to send contact notification to admin:', emailError);
      // Don't fail the request if email fails
    }

    res.status(201).json({
      success: true,
      message: 'Contact message submitted successfully. We will get back to you within 24-48 hours.',
      data: {
        id: contactSubmission._id,
        submittedAt: contactSubmission.createdAt
      }
    });

  } catch (error) {
    logger.error('Contact submission error:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to submit contact message. Please try again later.'
    });
  }
});

// All contact management and statistics routes require an authenticated admin
router.use(verifyToken, requireAdminPageAccess('contact'));

// GET /api/contact/submissions - List contact submissions (admin only)
router.get('/submissions', async (req, res) => {
  try {
    const { page = 1, limit = 20, status, priority, department, category, search } = req.query;
    const parsedPage = Math.max(1, parseInt(page, 10) || 1);
    const parsedLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    
    const filter = {};
    if (status) {
      if (!VALID_CONTACT_STATUSES.has(String(status))) {
        return res.status(400).json({ success: false, error: 'Invalid status filter' });
      }
      filter.status = String(status);
    }
    if (priority) {
      if (!VALID_CONTACT_PRIORITIES.has(String(priority))) {
        return res.status(400).json({ success: false, error: 'Invalid priority filter' });
      }
      filter.priority = String(priority);
    }
    const deptValue = department || category;
    if (deptValue && typeof deptValue === 'string') filter.department = deptValue.trim();
    if (search && typeof search === 'string' && search.trim()) {
      const escaped = search.trim().slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      filter.$or = [
        { name: { $regex: escaped, $options: 'i' } },
        { email: { $regex: escaped, $options: 'i' } },
        { subject: { $regex: escaped, $options: 'i' } },
      ];
    }

    const submissions = await ContactSubmission.find(filter)
      .sort({ createdAt: -1 })
      .limit(parsedLimit)
      .skip((parsedPage - 1) * parsedLimit)
      .populate('assignedTo', 'fullName email')
      .populate('respondedBy', 'fullName email');

    const total = await ContactSubmission.countDocuments(filter);

    res.json({
      success: true,
      data: {
        submissions,
        pagination: {
          page: parsedPage,
          limit: parsedLimit,
          total,
          pages: Math.ceil(total / parsedLimit)
        }
      }
    });

  } catch (error) {
    logger.error('Error fetching contact submissions:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch contact submissions'
    });
  }
});

// GET /api/contact/submissions/:id - Get contact submission details
router.get('/submissions/:id', async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, error: 'Invalid submission ID' });
    }
    
    const submission = await ContactSubmission.findById(id)
      .populate('assignedTo', 'fullName email')
      .populate('respondedBy', 'fullName email');

    if (!submission) {
      return res.status(404).json({
        success: false,
        error: 'Contact submission not found'
      });
    }

    res.json({
      success: true,
      data: submission
    });

  } catch (error) {
    logger.error('Error fetching contact submission:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch contact submission'
    });
  }
});

// PUT /api/contact/submissions/:id - Update contact submission status
router.put('/submissions/:id', async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, error: 'Invalid submission ID' });
    }
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const { status, priority, assignedTo, response } = body;

    const updateData = {};
    if (status !== undefined) {
      if (!VALID_CONTACT_STATUSES.has(String(status))) {
        return res.status(400).json({ success: false, error: 'Invalid contact submission status' });
      }
      updateData.status = String(status);
    }
    if (priority !== undefined) {
      if (!VALID_CONTACT_PRIORITIES.has(String(priority))) {
        return res.status(400).json({ success: false, error: 'Invalid contact submission priority' });
      }
      updateData.priority = String(priority);
    }
    if (assignedTo !== undefined && assignedTo !== null && assignedTo !== '') {
      if (!mongoose.isValidObjectId(assignedTo)) {
        return res.status(400).json({ success: false, error: 'Invalid assignedTo user ID' });
      }
      updateData.assignedTo = assignedTo;
    }
    if (response !== undefined) {
      if (typeof response !== 'string' || response.length > 2000) {
        return res.status(400).json({ success: false, error: 'Response must be a string up to 2000 characters' });
      }
      if (response.trim()) {
        updateData.response = response.trim();
        updateData.respondedAt = new Date();
        updateData.respondedBy = req.user.id || req.user._id;
      }
    }

    const submission = await ContactSubmission.findByIdAndUpdate(
      id,
      updateData,
      { new: true, runValidators: true }
    ).populate('assignedTo', 'fullName email')
     .populate('respondedBy', 'fullName email');

    if (!submission) {
      return res.status(404).json({
        success: false,
        error: 'Contact submission not found'
      });
    }

    res.json({
      success: true,
      message: 'Contact submission updated successfully',
      data: submission
    });

  } catch (error) {
    logger.error('Error updating contact submission:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to update contact submission'
    });
  }
});

// DELETE /api/contact/submissions/:id - Delete contact submission
router.delete('/submissions/:id', async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, error: 'Invalid submission ID' });
    }
    
    const submission = await ContactSubmission.findByIdAndDelete(id);
    
    if (!submission) {
      return res.status(404).json({
        success: false,
        error: 'Contact submission not found'
      });
    }

    res.json({
      success: true,
      message: 'Contact submission deleted successfully'
    });

  } catch (error) {
    logger.error('Error deleting contact submission:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to delete contact submission'
    });
  }
});

// GET /api/contact/stats - Get contact submission statistics
router.get('/stats', async (req, res) => {
  try {
    const stats = await ContactSubmission.aggregate([
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          new: { $sum: { $cond: [{ $eq: ['$status', 'new'] }, 1, 0] } },
          inProgress: { $sum: { $cond: [{ $eq: ['$status', 'in_progress'] }, 1, 0] } },
          resolved: { $sum: { $cond: [{ $eq: ['$status', 'resolved'] }, 1, 0] } },
          closed: { $sum: { $cond: [{ $eq: ['$status', 'closed'] }, 1, 0] } }
        }
      }
    ]);

    const departmentStats = await ContactSubmission.aggregate([
      {
        $group: {
          _id: '$department',
          count: { $sum: 1 }
        }
      },
      { $sort: { count: -1 } }
    ]);

    res.json({
      success: true,
      data: {
        overview: stats[0] || { total: 0, new: 0, inProgress: 0, resolved: 0, closed: 0 },
        byDepartment: departmentStats
      }
    });

  } catch (error) {
    logger.error('Error fetching contact stats:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch contact statistics'
    });
  }
});

module.exports = router;
