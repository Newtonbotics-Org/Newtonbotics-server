const fs = require('fs');
const path = require('path');
const logger = require('../utils/logger');

const PAYMENT_QR_ASSET_PATH = path.join(__dirname, '../assets/phonepe-payment-qr.jpg');
const PAYMENT_QR_CID = 'phonepe-payment-qr.jpg';
let cachedPaymentQrBase64 = null;

function getPaymentQrAttachment() {
  if (cachedPaymentQrBase64 === null) {
    try {
      cachedPaymentQrBase64 = fs.readFileSync(PAYMENT_QR_ASSET_PATH).toString('base64');
    } catch (err) {
      logger.warn('Could not read bundled payment QR asset:', err?.message);
      cachedPaymentQrBase64 = '';
    }
  }
  return cachedPaymentQrBase64
    ? [{ name: PAYMENT_QR_CID, content: cachedPaymentQrBase64 }]
    : [];
}

function normalizeExternalQrImageUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return '';

  const driveFileMatch = /^https?:\/\/drive\.google\.com\/file\/d\/([^/]+)\//i.exec(trimmed);
  if (driveFileMatch) {
    return `https://drive.google.com/uc?export=view&id=${encodeURIComponent(driveFileMatch[1])}`;
  }
  const driveOpenMatch = /^https?:\/\/drive\.google\.com\/open\?id=([^&]+)/i.exec(trimmed);
  if (driveOpenMatch) {
    return `https://drive.google.com/uc?export=view&id=${encodeURIComponent(driveOpenMatch[1])}`;
  }
  return trimmed;
}

function resolvePaymentQrForEmail(paymentQrUrl) {
  const externalHref =
    paymentQrUrl && typeof paymentQrUrl === 'string' && /^https?:\/\//i.test(paymentQrUrl.trim())
      ? paymentQrUrl.trim()
      : '';
  const externalImgSrc = normalizeExternalQrImageUrl(externalHref);

  if (externalImgSrc) {
    return {
      imgSrc: externalImgSrc,
      href: externalHref,
      attachments: [],
      isInlineCid: false,
    };
  }

  const attachments = getPaymentQrAttachment();
  if (attachments.length > 0) {
    return {
      imgSrc: `cid:${PAYMENT_QR_CID}`,
      href: '',
      attachments,
      isInlineCid: true,
    };
  }

  return { imgSrc: '', href: '', attachments: [], isInlineCid: false };
}

const BREVO_API_URL = 'https://api.brevo.com/v3/smtp/email';
const BREVO_TIMEOUT_MS = 10000;
const BREVO_MAX_RETRIES = 2;
const EMAIL_COOLDOWN_MS = 60 * 1000;
const emailCooldownMap = new Map();
const DEFAULT_CLUB_EMAIL = 'robotics.club@rishihood.edu.in';
const DEFAULT_CLUB_NAME = 'NewtonBotics';

function getSenderConfig() {
  return {
    email: (process.env.EMAIL_FROM || process.env.BREVO_SENDER_EMAIL || DEFAULT_CLUB_EMAIL).trim(),
    name: (process.env.EMAIL_FROM_NAME || DEFAULT_CLUB_NAME).trim(),
  };
}

function getReplyToConfig() {
  return {
    email: (process.env.EMAIL_REPLY_TO || DEFAULT_CLUB_EMAIL).trim(),
    name: (process.env.EMAIL_REPLY_TO_NAME || process.env.EMAIL_FROM_NAME || DEFAULT_CLUB_NAME).trim(),
  };
}

const fromEmail = getSenderConfig().email;

function sanitizeRecipientForLog(to) {
  const list = Array.isArray(to) ? to : String(to || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (list.length === 0) return 'none';
  if (list.length > 1) return `${list.length} recipients`;
  const email = String(list[0]);
  const atIdx = email.indexOf('@');
  return atIdx > 0 ? `***@${email.slice(atIdx + 1)}` : 'redacted';
}

function shouldSuppressByCooldown(dedupKey, cooldownMs = EMAIL_COOLDOWN_MS) {
  if (!dedupKey || cooldownMs <= 0) return false;
  const now = Date.now();
  for (const [k, exp] of emailCooldownMap.entries()) {
    if (exp <= now) emailCooldownMap.delete(k);
  }
  const existing = emailCooldownMap.get(dedupKey);
  if (existing && existing > now) return true;
  if (emailCooldownMap.size >= 2000) {
    const oldest = emailCooldownMap.keys().next().value;
    if (oldest) emailCooldownMap.delete(oldest);
  }
  emailCooldownMap.set(dedupKey, now + cooldownMs);
  return false;
}

function getFrontendBaseUrl() {
  const configured = (process.env.FRONTEND_URL || process.env.APP_BASE_URL || '').trim().replace(/\/+$/, '');
  if (configured) {
    return configured;
  }
  if (process.env.NODE_ENV === 'production') {
    return 'https://newtonbotics.in';
  }
  return 'http://localhost:3000';
}

function parseRecipients(to) {
  if (Array.isArray(to)) {
    return to.filter(Boolean).map((email) => ({ email: String(email).trim() }));
  }

  return String(to)
    .split(',')
    .map((email) => email.trim())
    .filter(Boolean)
    .map((email) => ({ email }));
}

function isBrevoConfigured() {
  return Boolean(process.env.BREVO_API_KEY?.trim());
}

async function sendEmail({
  to,
  subject,
  html,
  text,
  attachments = [],
  dedupKey,
  cooldownMs,
  replyTo,
  isInternalNotification = false,
  containsSensitiveContent = false,
}) {
  if (!isBrevoConfigured()) {
    logger.warn('BREVO_API_KEY not configured. Logging email instead.');
    logger.info(`EMAIL to=${sanitizeRecipientForLog(to)} subject=${subject}`);
    return { sent: false, mocked: true };
  }

  if (shouldSuppressByCooldown(dedupKey, cooldownMs)) {
    logger.info('Skipped duplicate email within cooldown window', {
      recipient: sanitizeRecipientForLog(to),
      subject,
    });
    return { sent: false, skipped: true, reason: 'cooldown' };
  }

  const recipients = parseRecipients(to);
  if (recipients.length === 0) {
    throw new Error('At least one recipient email is required');
  }

  const sender = getSenderConfig();
  const resolvedReplyTo = replyTo?.email ? replyTo : getReplyToConfig();

  const payload = {
    sender,
    replyTo: {
      email: resolvedReplyTo.email,
      name: resolvedReplyTo.name,
    },
    to: recipients,
    subject,
    htmlContent: html,
    textContent: text || stripHtml(html || ''),
  };

  if (Array.isArray(attachments) && attachments.length > 0) {
    payload.attachment = attachments
      .filter((item) => item && item.name && item.content)
      .map((item) => ({ name: item.name, content: item.content }));
  }

  for (let attempt = 0; attempt <= BREVO_MAX_RETRIES; attempt += 1) {
    try {
      const response = await fetch(BREVO_API_URL, {
        method: 'POST',
        headers: {
          'api-key': process.env.BREVO_API_KEY,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(BREVO_TIMEOUT_MS),
      });

      const data = await response.json().catch(() => ({}));

      if (!response.ok) {
        const message = data?.message || data?.code || response.statusText;
        const isTransient = response.status >= 500 || response.status === 408 || response.status === 429;
        if (isTransient && attempt < BREVO_MAX_RETRIES) {
          if (process.env.NODE_ENV !== 'test') {
            await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
          }
          continue;
        }
        logger.error('Brevo email failed', {
          statusCode: response.status,
          code: data?.code || 'BREVO_ERROR',
          message,
          recipient: sanitizeRecipientForLog(to),
        });
        const error = new Error(`Email delivery failed: ${message}`);
        error.code = 'EMAIL_SEND_FAILED';
        error.statusCode = response.status;
        error.deliveryOutcome = isTransient ? 'uncertain' : 'failed';
        throw error;
      }

      logger.info(`Email sent via Brevo to ${sanitizeRecipientForLog(to)}: ${data.messageId || 'ok'}`);

      // Optional sanitized outgoing email notification to club mailbox (never for internal notifications or loops)
      const notifyEnabled = process.env.OUTGOING_EMAIL_NOTIFY_ENABLED === 'true';
      const clubNotifyEmail = (process.env.ADMIN_NOTIFY_EMAIL || DEFAULT_CLUB_EMAIL).trim().toLowerCase();
      const alreadyTargetedClub = recipients.some((r) => r.email.toLowerCase() === clubNotifyEmail);
      if (notifyEnabled && !isInternalNotification && !alreadyTargetedClub && clubNotifyEmail) {
        const sanitizedRecipient = sanitizeRecipientForLog(to);
        const safeSubject = containsSensitiveContent ? 'Security / Authentication Email Dispatched' : subject;
        await sendEmail({
          to: clubNotifyEmail,
          subject: `[Club Copy] ${safeSubject}`,
          html: buildHtml('Outgoing Email Notification', `
            <p>An automated email was dispatched by NewtonBotics.</p>
            <p><strong>Recipient:</strong> ${escapeHtml(sanitizedRecipient)}</p>
            <p><strong>Category:</strong> ${containsSensitiveContent ? 'Security / Authentication (details redacted)' : escapeHtml(subject)}</p>
          `),
          text: `Automated email dispatched to ${sanitizedRecipient} (${containsSensitiveContent ? 'Security / Authentication - details redacted' : subject})`,
          isInternalNotification: true,
          dedupKey: `club-notify:${sanitizedRecipient}:${safeSubject}`,
          cooldownMs: 60 * 1000,
        }).catch((notifyErr) => {
          logger.warn('Failed to send optional club outgoing notification', { message: notifyErr.message });
        });
      }

      return { sent: true, ...data };
    } catch (err) {
      if (err.code === 'EMAIL_SEND_FAILED') {
        throw err;
      }
      if (attempt < BREVO_MAX_RETRIES) {
        if (process.env.NODE_ENV !== 'test') {
          await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
        }
        continue;
      }
      err.deliveryOutcome = 'uncertain';
      logger.error('Brevo email request failed', {
        name: err.name,
        message: err.message,
        recipient: sanitizeRecipientForLog(to),
      });
      throw err;
    }
  }
}

function buildHtml(title, body) {
  return `
  <div style="font-family:Inter,Arial,sans-serif; max-width:640px; margin:0 auto;">
    <h2 style="color:#111827;">${title}</h2>
    <div style="color:#374151; line-height:1.6;">${body}</div>
    <hr style="margin:24px 0; border:none; border-top:1px solid #e5e7eb;" />
    <div style="color:#6b7280; font-size:12px;">This is an automated message from NewtonBotics.</div>
  </div>`;
}

async function sendPasswordResetEmail({ email, token }) {
  const link = `${getFrontendBaseUrl()}/reset-password?token=${encodeURIComponent(token)}`;
  const subject = 'Reset your NewtonBotics password';
  const html = buildHtml('Reset your password', `
    <p>We received a request to reset your password.</p>
    <p><a href="${link}">Click here to reset your password</a>. This link will expire in 1 hour.</p>
  `);
  const text = `Reset your password: ${link}`;
  return sendEmail({ to: email, subject, html, text, containsSensitiveContent: true });
}

async function sendPasswordResetOtpEmail({ email, otp }) {
  const subject = 'Your NewtonBotics password reset code';
  const html = buildHtml('Password reset code', `
    <p>Use the following one-time code to reset your password:</p>
    <p style="font-size:24px; letter-spacing:4px; font-weight:700; color:#111827;">${otp}</p>
    <p>This code expires in 10 minutes. If you didn't request this, you can safely ignore this email.</p>
  `);
  const text = `Your password reset code is: ${otp} (expires in 10 minutes)`;
  return sendEmail({
    to: email,
    subject,
    html,
    text,
    dedupKey: `otp:${String(email).trim().toLowerCase()}:${otp}`,
    cooldownMs: 30 * 1000,
    containsSensitiveContent: true,
  });
}

async function sendEnvVaultOtpEmail({ email, otp }) {
  const subject = 'Your NewtonBotics env vault access code';
  const html = buildHtml('Env vault access code', `
    <p>Use the following one-time code to unlock the environment vault in the admin Docs page:</p>
    <p style="font-size:24px; letter-spacing:4px; font-weight:700; color:#111827;">${otp}</p>
    <p>This code expires in 10 minutes. If you didn't request this, secure your admin account immediately.</p>
  `);
  const text = `Your env vault access code is: ${otp} (expires in 10 minutes)`;
  return sendEmail({ to: email, subject, html, text, containsSensitiveContent: true });
}

async function sendRoleAssignedEmail({ email, fullName, role }) {
  const subject = 'Your NewtonBotics role has been updated';
  const html = buildHtml('Role updated', `
    <p>Hello ${fullName || ''},</p>
    <p>Your role has been updated to <strong>${role}</strong>. You now have access to additional features.</p>
  `);
  const text = `Your role has been updated to ${role}.`;
  return sendEmail({ to: email, subject, html, text });
}

async function sendContactAcknowledgement({ name, email }) {
  const subject = 'We received your message';
  const html = buildHtml('Thanks for contacting NewtonBotics', `
    <p>Hi ${name || ''},</p>
    <p>We have received your message and will get back to you shortly.</p>
  `);
  const text = `Hi ${name || ''}, we received your message and will reply soon.`;
  return sendEmail({
    to: email,
    subject,
    html,
    text,
    dedupKey: `contact-ack:${String(email).trim().toLowerCase()}`,
    cooldownMs: 60 * 1000,
  });
}

async function sendContactNotificationToAdmin({ subject: sub, name, email, message, phone, category }) {
  const adminEmail = process.env.ADMIN_NOTIFY_EMAIL || fromEmail;
  const subject = `[Contact] ${sub} from ${name}`;
  const html = buildHtml('New contact submission', `
    <p><strong>From:</strong> ${name} (${email})</p>
    <p><strong>Subject:</strong> ${sub}</p>
    <p><strong>Category:</strong> ${category || 'General'}</p>
    <p><strong>Phone:</strong> ${phone || 'Not provided'}</p>
    <p><strong>Message:</strong></p>
    <p>${message}</p>
  `);
  const text = `From: ${name} <${email}>, Subject: ${sub}, Category: ${category || 'General'}, Phone: ${phone || 'Not provided'}, Message: ${message}`;
  return sendEmail({ to: adminEmail, subject, html, text, isInternalNotification: true });
}

module.exports = {
  sendEmail,
  sendPasswordResetEmail,
  sendPasswordResetOtpEmail,
  sendEnvVaultOtpEmail,
  sendRoleAssignedEmail,
  sendContactAcknowledgement,
  sendContactNotificationToAdmin,
};

async function sendProjectCreatedNotification({ project, recipients = [] }) {
  if (!project) return;
  const subject = `New Project Created: ${project.title}`;
  const link = `${getFrontendBaseUrl()}/projects/${project._id}`;
  const html = buildHtml('New Project Created', `
    <p><strong>${project.title}</strong> has been created.</p>
    <p>Status: ${project.status}</p>
    <p><a href="${link}">View Project</a></p>
  `);
  const text = `New project created: ${project.title} (${link})`;
  const toList = recipients.filter(Boolean);
  if (toList.length === 0) return;
  return sendEmail({ to: toList.join(','), subject, html, text });
}

async function sendWorkshopRegistrationEmail({ workshop, userEmail }) {
  if (!workshop || !userEmail) return;
  const subject = `Workshop Registration: ${workshop.title}`;
  const html = buildHtml('Registration Confirmed', `
    <p>You are registered for <strong>${workshop.title}</strong>.</p>
    <p>Start: ${new Date(workshop.startDate).toLocaleString()}</p>
    <p>Location: ${workshop.location || 'TBA'}</p>
  `);
  const text = `Registered for ${workshop.title}`;
  return sendEmail({ to: userEmail, subject, html, text });
}

async function sendInventoryCheckoutEmail({ equipment, userEmail, quantity, expectedReturnDate }) {
  if (!equipment || !userEmail) return;
  const subject = `Equipment Checkout: ${equipment.name}`;
  const html = buildHtml('Checkout Confirmed', `
    <p>You checked out <strong>${equipment.name}</strong> (x${quantity}).</p>
    <p>Expected return: ${new Date(expectedReturnDate).toLocaleDateString()}</p>
    <p>Location: ${equipment.location || 'Inventory Desk'}</p>
  `);
  const text = `Checked out ${equipment.name} x${quantity}. Expected return ${new Date(expectedReturnDate).toDateString()}`;
  return sendEmail({ to: userEmail, subject, html, text });
}

module.exports.sendProjectCreatedNotification = sendProjectCreatedNotification;
module.exports.sendWorkshopRegistrationEmail = sendWorkshopRegistrationEmail;
module.exports.sendInventoryCheckoutEmail = sendInventoryCheckoutEmail;

async function sendProjectStatusChangedEmail({ project, oldStatus, newStatus, recipients = [] }) {
  if (!project || !oldStatus || !newStatus) return;
  const subject = `Project Status Updated: ${project.title}`;
  const link = `${getFrontendBaseUrl()}/projects/${project._id}`;
  const html = buildHtml('Project Status Changed', `
    <p><strong>${project.title}</strong> status updated from <strong>${oldStatus}</strong> to <strong>${newStatus}</strong>.</p>
    <p><a href="${link}">View Project</a></p>
  `);
  const text = `Project ${project.title} status: ${oldStatus} -> ${newStatus}. ${link}`;
  const toList = recipients.filter(Boolean);
  if (toList.length === 0) return;
  return sendEmail({ to: toList.join(','), subject, html, text });
}

async function sendProjectRequestStatusEmail({ request, newStatus, recipientEmail }) {
  if (!request || !recipientEmail) return;
  const subject = `Project Request ${newStatus.replace('_', ' ').toUpperCase()}: ${request.title}`;
  const html = buildHtml('Project Request Update', `
    <p>Your project request <strong>${request.title}</strong> is now <strong>${newStatus}</strong>.</p>
  `);
  const text = `Your project request ${request.title} is now ${newStatus}.`;
  return sendEmail({ to: recipientEmail, subject, html, text });
}

module.exports.sendProjectStatusChangedEmail = sendProjectStatusChangedEmail;
module.exports.sendProjectRequestStatusEmail = sendProjectRequestStatusEmail;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function withTimeout(promise, timeoutMs) {
  if (!timeoutMs || timeoutMs <= 0) return promise;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => {
        const err = new Error(`Email provider timed out after ${timeoutMs}ms`);
        err.deliveryOutcome = 'uncertain';
        reject(err);
      }, timeoutMs);
    }),
  ]);
}

async function sendNewsletterCampaign({
  campaign,
  recipients,
  isTest = false,
  batchSize = 10,
  batchDelayMs = process.env.NODE_ENV === 'test' ? 0 : 100,
  emailTimeoutMs = 10000,
}) {
  if (!campaign || !recipients || recipients.length === 0) {
    throw new Error('Campaign and recipients are required');
  }

  const results = {
    sent: 0,
    failed: 0,
    uncertain: 0,
    deliveredEmails: [],
    failedEmails: [],
    uncertainEmails: [],
    errors: [],
  };

  const safeBatchSize = Math.max(1, Math.min(50, Number(batchSize) || 10));
  const batches = [];

  for (let i = 0; i < recipients.length; i += safeBatchSize) {
    batches.push(recipients.slice(i, i + safeBatchSize));
  }

  for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
    const batch = batches[batchIndex];
    const batchPromises = batch.map(async (recipient) => {
      try {
        const safeFirstName = escapeHtml(recipient.firstName || '');
        const safeLastName = escapeHtml(recipient.lastName || '');
        let personalizedContent = String(campaign.content || '')
          .replace(/{{firstName}}/g, safeFirstName)
          .replace(/{{lastName}}/g, safeLastName);
        const personalizedSubject = String(campaign.subject || '')
          .replace(/{{firstName}}/g, recipient.firstName || '')
          .replace(/{{lastName}}/g, recipient.lastName || '');

        const unsubscribeLink = `${getFrontendBaseUrl()}/newsletter/unsubscribe?email=${encodeURIComponent(recipient.email)}`;
        personalizedContent += `<br><br><hr><p style="font-size:12px; color:#666;"><a href="${unsubscribeLink}">Unsubscribe from this newsletter</a></p>`;

        const html = buildNewsletterHtml(campaign.title, personalizedContent, campaign.template);
        const text = stripHtml(personalizedContent);

        await withTimeout(
          sendEmail({
            to: recipient.email,
            subject: isTest ? `[TEST] ${personalizedSubject}` : personalizedSubject,
            html,
            text,
          }),
          emailTimeoutMs
        );

        results.sent += 1;
        results.deliveredEmails.push(String(recipient.email).toLowerCase());
        logger.info(`Newsletter sent to ${recipient.email}`, { campaignId: campaign._id, isTest });
      } catch (error) {
        const outcome = error?.deliveryOutcome === 'failed' ? 'failed' : 'uncertain';
        const normalizedEmail = String(recipient.email).toLowerCase();
        if (outcome === 'uncertain') {
          results.uncertain += 1;
          results.uncertainEmails.push(normalizedEmail);
        } else {
          results.failed += 1;
          results.failedEmails.push(normalizedEmail);
        }
        if (results.errors.length < 50) {
          results.errors.push({
            email: recipient.email,
            error: error?.message || 'Delivery failed',
            outcome,
          });
        }
        logger.error(`Failed to send newsletter to ${recipient.email}`, {
          campaignId: campaign._id,
          error: error?.message || 'Delivery failed',
          outcome,
          isTest,
        });
      }
    });

    await Promise.allSettled(batchPromises);

    if (batchDelayMs > 0 && batchIndex < batches.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, batchDelayMs));
    }
  }

  return results;
}

function buildNewsletterHtml(title, content, template = 'default') {
  const baseStyles = `
    <style>
      body { font-family: Inter, Arial, sans-serif; line-height: 1.6; color: #374151; margin: 0; padding: 0; }
      .container { max-width: 640px; margin: 0 auto; padding: 20px; }
      .header { background: #111827; color: white; padding: 20px; text-align: center; }
      .content { padding: 20px; background: white; }
      .footer { background: #f9fafb; padding: 15px; text-align: center; font-size: 12px; color: #6b7280; }
      .unsubscribe { margin-top: 20px; padding-top: 20px; border-top: 1px solid #e5e7eb; }
      .unsubscribe a { color: #6b7280; text-decoration: none; }
      .unsubscribe a:hover { text-decoration: underline; }
    </style>
  `;

  const templateStyles = {
    news: `
      <style>
        .news-header { background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); }
        .news-title { font-size: 28px; font-weight: bold; margin-bottom: 10px; }
        .news-meta { font-size: 14px; opacity: 0.9; }
      </style>
    `,
    announcement: `
      <style>
        .announcement-header { background: linear-gradient(135deg, #f093fb 0%, #f5576c 100%); }
        .announcement-title { font-size: 32px; font-weight: bold; text-transform: uppercase; }
      </style>
    `,
    event: `
      <style>
        .event-header { background: linear-gradient(135deg, #4facfe 0%, #00f2fe 100%); }
        .event-title { font-size: 30px; font-weight: bold; }
        .event-highlight { background: #fef3c7; padding: 15px; border-left: 4px solid #f59e0b; margin: 20px 0; }
      </style>
    `,
    default: '',
  };

  const headerClass = template === 'default' ? 'header' : `${template}-header`;
  const titleClass = template === 'default' ? '' : `${template}-title`;

  return `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>${title}</title>
      ${baseStyles}
      ${templateStyles[template] || templateStyles.default}
    </head>
    <body>
      <div class="container">
        <div class="${headerClass}">
          <h1 class="${titleClass}">${title}</h1>
          <div class="news-meta">NewtonBotics Newsletter</div>
        </div>
        <div class="content">
          ${content}
        </div>
        <div class="footer">
          <p>This newsletter was sent by NewtonBotics</p>
          <div class="unsubscribe">
            <a href="{{unsubscribeLink}}">Unsubscribe from this newsletter</a>
          </div>
        </div>
      </div>
    </body>
    </html>
  `;
}

function stripHtml(html) {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

async function sendTestNewsletter({ campaign, testEmails }) {
  if (!campaign || !testEmails || testEmails.length === 0) {
    throw new Error('Campaign and test emails are required');
  }

  const testRecipients = testEmails.map((email) => ({ email }));
  return sendNewsletterCampaign({ campaign, recipients: testRecipients, isTest: true });
}

module.exports.sendNewsletterCampaign = sendNewsletterCampaign;
module.exports.sendTestNewsletter = sendTestNewsletter;

function formatServiceLabel(serviceType) {
  if (serviceType === 'doom_special') return 'Doom Special';
  return serviceType === 'laser_engraving' ? 'Laser Engraving' : '3D Printing';
}

function buildTrackingLink(trackingToken) {
  const frontendBase = getFrontendBaseUrl();
  return `${frontendBase}/orders/track?token=${encodeURIComponent(trackingToken || '')}`;
}

async function sendFabricationOrderReceivedEmail({ order, trackingToken }) {
  if (!order?.customerEmail) {
    return { skipped: true, sent: false };
  }
  const trackingUrl = buildTrackingLink(trackingToken);
  const serviceLabel = formatServiceLabel(order.serviceType);
  const doomMetaHtml =
    order.serviceType === 'doom_special'
      ? `<br/><strong>Quantity:</strong> ${escapeHtml(order.quantity || 1)}<br/><strong>Estimated Preparation Time:</strong> ${escapeHtml(order.estimatedPrepTime || '3–4 days')}`
      : '';
  const doomMetaText =
    order.serviceType === 'doom_special'
      ? `\nQuantity: ${order.quantity || 1}\nEstimated Preparation Time: ${order.estimatedPrepTime || '3–4 days'}`
      : '';
  const subject = `Order Received: ${order.orderReference} (${serviceLabel})`;
  const html = `
    <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #111827;">
      <h2>We have received your ${escapeHtml(serviceLabel)} request</h2>
      <p>Hi ${escapeHtml(order.customerName)},</p>
      <p>Your order has been logged for review by the NewtonBotics Lab team.</p>
      <p><strong>Order Reference:</strong> ${escapeHtml(order.orderReference)}<br/>
         <strong>Service:</strong> ${escapeHtml(serviceLabel)}<br/>
         <strong>Model:</strong> ${escapeHtml(order.modelName)}<br/>
         <strong>Status:</strong> ${escapeHtml(order.status)}${doomMetaHtml}</p>
      <p>You will receive a quotation email once your order has been reviewed.</p>
      <p><a href="${escapeHtml(trackingUrl)}">Track your order status</a></p>
    </div>
  `;
  const text = `Order Received: ${order.orderReference}\nService: ${serviceLabel}\nModel: ${order.modelName}\nStatus: ${order.status}${doomMetaText}\nTrack your order: ${trackingUrl}`;
  return sendEmail({ to: order.customerEmail, subject, html, text });
}

async function sendFabricationQuotationEmail({ order, trackingToken, paymentQrUrl, paymentInstructions }) {
  if (!order?.customerEmail) {
    return { skipped: true, sent: false };
  }
  const trackingUrl = buildTrackingLink(trackingToken);
  const serviceLabel = formatServiceLabel(order.serviceType);
  const isDoom = order.serviceType === 'doom_special';
  const subject = `Quotation Ready: ${order.orderReference} (₹${order.quotedAmount})`;
  const qr = resolvePaymentQrForEmail(paymentQrUrl);
  const qrImgHtml = qr.imgSrc
    ? `<img src="${escapeHtml(qr.imgSrc)}" alt="NewtonBotics PhonePe Payment QR Code" style="display:block;width:100%;max-width:240px;height:auto;margin:0 auto;border:1px solid #e5e7eb;border-radius:8px;padding:6px;background:#ffffff;" />`
    : '';
  const qrInteractiveHtml = qrImgHtml
    ? qr.href
      ? `<a href="${escapeHtml(qr.href)}" target="_blank" rel="noopener noreferrer" style="display:inline-block;text-decoration:none;">${qrImgHtml}</a>`
      : qrImgHtml
    : '';
  const qrBlock = qrInteractiveHtml
    ? `<div style="margin:18px 0;padding:16px;border:1px solid #e5e7eb;border-radius:10px;background:#f9fafb;text-align:center;">
         <p style="margin:0 0 10px 0;font-size:14px;font-weight:700;color:#111827;">Scan &amp; Pay via PhonePe / UPI</p>
         ${qrInteractiveHtml}
         <p style="margin:10px 0 0 0;font-size:12px;color:#4b5563;">Include Order Reference <strong>${escapeHtml(order.orderReference)}</strong> in payment remarks.</p>
       </div>`
    : '';
  const doomMetaHtml = isDoom
    ? `<p><strong>Quantity:</strong> ${escapeHtml(order.quantity || 1)}<br/><strong>Estimated Preparation Time:</strong> ${escapeHtml(order.estimatedPrepTime || '3–4 days')}</p>`
    : '';
  const headerAccent = isDoom
    ? 'border-left:4px solid #10b981;padding-left:12px;'
    : '';
  const html = `
    <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #111827; max-width: 600px; margin: 0 auto;">
      <h2 style="${headerAccent}">Your ${escapeHtml(serviceLabel)} order is approved</h2>
      <p>Hi ${escapeHtml(order.customerName)},</p>
      <p>Your order <strong>${escapeHtml(order.orderReference)}</strong> for <strong>${escapeHtml(order.modelName)}</strong> has been reviewed and approved.</p>
      ${doomMetaHtml}
      <p><strong>Quoted Amount:</strong> ₹${escapeHtml(order.quotedAmount)}</p>
      <p><strong>Payment Instructions:</strong><br/>${escapeHtml(paymentInstructions || 'Complete payment and share your payment reference with the lab team.')}</p>
      ${qrBlock}
      <p>Production will begin once payment receipt is confirmed by our team.</p>
      <p><a href="${escapeHtml(trackingUrl)}">Track your order status</a></p>
    </div>
  `;
  const qrTextLine = qr.href
    ? `Payment QR: ${qr.href}\n`
    : qr.isInlineCid
      ? 'Payment QR: See attached PhonePe QR code image in this email.\n'
      : '';
  const text = `Quotation Ready for ${order.orderReference}\nService: ${serviceLabel}\nModel: ${order.modelName}\nQuoted Amount: ₹${order.quotedAmount}\nPayment Instructions: ${paymentInstructions || ''}\n${qrTextLine}Track your order: ${trackingUrl}`;
  return sendEmail({
    to: order.customerEmail,
    subject,
    html,
    text,
    attachments: qr.attachments,
  });
}

async function sendFabricationPaymentConfirmedEmail({ order, trackingToken }) {
  if (!order?.customerEmail) {
    return { skipped: true, sent: false };
  }
  const trackingUrl = buildTrackingLink(trackingToken);
  const serviceLabel = formatServiceLabel(order.serviceType);
  const deliveryStr = order.estimatedDeliveryDate
    ? new Date(order.estimatedDeliveryDate).toDateString()
    : 'At least 7 days from payment confirmation';
  const subject = `Payment Confirmed: ${order.orderReference}`;
  const html = `
    <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #111827;">
      <h2>Payment confirmed for ${escapeHtml(order.orderReference)}</h2>
      <p>Hi ${escapeHtml(order.customerName)},</p>
      <p>We have confirmed your payment of <strong>₹${escapeHtml(order.quotedAmount)}</strong> for <strong>${escapeHtml(order.modelName)}</strong> (${escapeHtml(serviceLabel)}).</p>
      <p><strong>Expected Delivery Date:</strong> ${escapeHtml(deliveryStr)}</p>
      <p><a href="${escapeHtml(trackingUrl)}">Track your order status</a></p>
    </div>
  `;
  const text = `Payment Confirmed for ${order.orderReference}\nAmount: ₹${order.quotedAmount}\nExpected Delivery Date: ${deliveryStr}\nTrack your order: ${trackingUrl}`;
  return sendEmail({ to: order.customerEmail, subject, html, text });
}

async function sendFabricationStatusEmail({ order, trackingToken, statusLabel, reason }) {
  if (!order?.customerEmail) {
    return { skipped: true, sent: false };
  }
  const trackingUrl = buildTrackingLink(trackingToken);
  const serviceLabel = formatServiceLabel(order.serviceType);
  const subject = `Order ${statusLabel}: ${order.orderReference}`;
  const reasonHtml = reason ? `<p><strong>Details:</strong> ${escapeHtml(reason)}</p>` : '';
  const deliveryHtml = order.estimatedDeliveryDate
    ? `<p><strong>Expected Delivery Date:</strong> ${escapeHtml(new Date(order.estimatedDeliveryDate).toDateString())}</p>`
    : '';
  const html = `
    <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #111827;">
      <h2>Order Status Update: ${escapeHtml(statusLabel)}</h2>
      <p>Hi ${escapeHtml(order.customerName)},</p>
      <p>Your ${escapeHtml(serviceLabel)} order <strong>${escapeHtml(order.orderReference)}</strong> (${escapeHtml(order.modelName)}) is now <strong>${escapeHtml(statusLabel)}</strong>.</p>
      ${deliveryHtml}
      ${reasonHtml}
      <p><a href="${escapeHtml(trackingUrl)}">Track your order status</a></p>
    </div>
  `;
  const text = `Order ${statusLabel}: ${order.orderReference}\nModel: ${order.modelName}\n${reason ? `Details: ${reason}\n` : ''}Track your order: ${trackingUrl}`;
  return sendEmail({ to: order.customerEmail, subject, html, text });
}

async function sendOverdueCheckoutReminderEmail({ userEmail, userName, equipmentName, quantity, expectedReturnDate, daysLate }) {
  if (!userEmail) return { skipped: true, sent: false };
  const dueStr = expectedReturnDate ? new Date(expectedReturnDate).toDateString() : 'N/A';
  const subject = `Overdue Lab Equipment Reminder: ${equipmentName} (${daysLate} day${daysLate === 1 ? '' : 's'} late)`;
  const html = `
    <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #111827;">
      <h2>Overdue Equipment Return Reminder</h2>
      <p>Hi ${escapeHtml(userName || 'Member')},</p>
      <p>Your checked-out lab item <strong>${escapeHtml(equipmentName)}</strong> (Qty: ${escapeHtml(quantity)}) was due on <strong>${escapeHtml(dueStr)}</strong> and is currently <strong>${escapeHtml(daysLate)} day${daysLate === 1 ? '' : 's'} overdue</strong>.</p>
      <p>Please return the item to the NewtonBotics Lab or submit an extension request via <strong>My Activity → Checkouts</strong>.</p>
    </div>
  `;
  const text = `Overdue Equipment Reminder: ${equipmentName} (Qty: ${quantity}) was due on ${dueStr} (${daysLate} days late). Please return it or request an extension.`;
  return sendEmail({ to: userEmail, subject, html, text });
}

async function sendDamageLossNotificationEmail({ toEmails, equipmentName, reportType, memberName, reason, incidentDate }) {
  const recipients = Array.isArray(toEmails) ? toEmails.filter(Boolean) : [toEmails].filter(Boolean);
  if (recipients.length === 0) return { skipped: true, sent: false };
  const dateStr = incidentDate ? new Date(incidentDate).toDateString() : new Date().toDateString();
  const label = reportType === 'lost' ? 'Lost Equipment Report' : 'Damaged Equipment Report';
  const subject = `[Action Required] ${label}: ${equipmentName}`;
  const html = `
    <div style="font-family: Arial, sans-serif; line-height: 1.6; color: #111827;">
      <h2>${escapeHtml(label)}</h2>
      <p><strong>Item:</strong> ${escapeHtml(equipmentName)}<br/>
         <strong>Reported By:</strong> ${escapeHtml(memberName || 'Member')}<br/>
         <strong>Incident Date:</strong> ${escapeHtml(dateStr)}<br/>
         <strong>Reason:</strong> ${escapeHtml(reason || 'Not specified')}</p>
      <p>Please review this report in the Admin Panel under <strong>Inventory → Damaged / Lost</strong>.</p>
    </div>
  `;
  const text = `${label}: ${equipmentName}\nReported by: ${memberName || 'Member'}\nDate: ${dateStr}\nReason: ${reason || 'Not specified'}`;
  const results = await Promise.all(recipients.map((to) => sendEmail({ to, subject, html, text })));
  return { sent: results.some((r) => r?.sent), results };
}

module.exports.sendFabricationOrderReceivedEmail = sendFabricationOrderReceivedEmail;
module.exports.sendFabricationQuotationEmail = sendFabricationQuotationEmail;
module.exports.sendFabricationPaymentConfirmedEmail = sendFabricationPaymentConfirmedEmail;
module.exports.sendFabricationStatusEmail = sendFabricationStatusEmail;
module.exports.resolvePaymentQrForEmail = resolvePaymentQrForEmail;
module.exports.normalizeExternalQrImageUrl = normalizeExternalQrImageUrl;
module.exports.sendOverdueCheckoutReminderEmail = sendOverdueCheckoutReminderEmail;
module.exports.sendDamageLossNotificationEmail = sendDamageLossNotificationEmail;
