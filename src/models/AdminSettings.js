const mongoose = require('mongoose');

const DEFAULT_ADMIN_PANEL_SETTINGS = {
  security: {
    twoFactorEnabled: false,
    sessionTimeout: 30,
    passwordExpiry: 90,
    loginNotifications: true,
    apiKeyManagement: false,
  },
  integrations: {
    cloudinaryEnabled: true,
    cloudinaryCloudName: '',
    emailService: 'smtp',
    analyticsEnabled: false,
    backupEnabled: true,
  },
  system: {
    maintenanceMode: false,
    debugMode: false,
    logLevel: 'info',
    cacheEnabled: true,
    apiRateLimit: 1000,
  },
  fabrication: {
    paymentQrUrl: '',
    paymentInstructions: 'Scan the QR code to pay the quoted amount and include your Order Reference in the payment remarks.',
  },
};

const adminSettingsSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true, default: 'global' },
    security: {
      twoFactorEnabled: { type: Boolean, default: DEFAULT_ADMIN_PANEL_SETTINGS.security.twoFactorEnabled },
      sessionTimeout: { type: Number, min: 5, max: 1440, default: DEFAULT_ADMIN_PANEL_SETTINGS.security.sessionTimeout },
      passwordExpiry: { type: Number, min: 7, max: 3650, default: DEFAULT_ADMIN_PANEL_SETTINGS.security.passwordExpiry },
      loginNotifications: { type: Boolean, default: DEFAULT_ADMIN_PANEL_SETTINGS.security.loginNotifications },
      apiKeyManagement: { type: Boolean, default: DEFAULT_ADMIN_PANEL_SETTINGS.security.apiKeyManagement },
    },
    integrations: {
      cloudinaryEnabled: { type: Boolean, default: DEFAULT_ADMIN_PANEL_SETTINGS.integrations.cloudinaryEnabled },
      cloudinaryCloudName: { type: String, maxlength: 120, trim: true, default: DEFAULT_ADMIN_PANEL_SETTINGS.integrations.cloudinaryCloudName },
      emailService: { type: String, enum: ['smtp', 'sendgrid', 'ses'], default: DEFAULT_ADMIN_PANEL_SETTINGS.integrations.emailService },
      analyticsEnabled: { type: Boolean, default: DEFAULT_ADMIN_PANEL_SETTINGS.integrations.analyticsEnabled },
      backupEnabled: { type: Boolean, default: DEFAULT_ADMIN_PANEL_SETTINGS.integrations.backupEnabled },
    },
    system: {
      maintenanceMode: { type: Boolean, default: DEFAULT_ADMIN_PANEL_SETTINGS.system.maintenanceMode },
      debugMode: { type: Boolean, default: DEFAULT_ADMIN_PANEL_SETTINGS.system.debugMode },
      logLevel: { type: String, enum: ['error', 'warn', 'info', 'debug'], default: DEFAULT_ADMIN_PANEL_SETTINGS.system.logLevel },
      cacheEnabled: { type: Boolean, default: DEFAULT_ADMIN_PANEL_SETTINGS.system.cacheEnabled },
      apiRateLimit: { type: Number, min: 10, max: 100000, default: DEFAULT_ADMIN_PANEL_SETTINGS.system.apiRateLimit },
    },
    fabrication: {
      paymentQrUrl: { type: String, maxlength: 1000, trim: true, default: DEFAULT_ADMIN_PANEL_SETTINGS.fabrication.paymentQrUrl },
      paymentInstructions: { type: String, maxlength: 2000, trim: true, default: DEFAULT_ADMIN_PANEL_SETTINGS.fabrication.paymentInstructions },
    },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

adminSettingsSchema.statics.getOrCreateGlobalSettings = async function () {
  let doc = await this.findOne({ key: 'global' });
  if (!doc) {
    doc = await this.create({ key: 'global', ...DEFAULT_ADMIN_PANEL_SETTINGS });
  }
  return doc;
};

const AdminSettings = mongoose.model('AdminSettings', adminSettingsSchema);
AdminSettings.DEFAULT_ADMIN_PANEL_SETTINGS = DEFAULT_ADMIN_PANEL_SETTINGS;

module.exports = AdminSettings;
