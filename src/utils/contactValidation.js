const EMAIL_PATTERN = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

function validateAndNormalizeIndianMobile(raw) {
  if (typeof raw !== 'string') {
    return { valid: false, value: '', error: 'Valid Indian mobile number is required (10 digits, optional +91 or 91).' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, value: '', error: 'Mobile number is required.' };
  }
  if (/[a-zA-Z]/.test(trimmed)) {
    return { valid: false, value: '', error: 'Mobile number must contain digits only (optional +91 or 91 prefix).' };
  }
  if (!/^[+\d\s\-()]+$/.test(trimmed)) {
    return { valid: false, value: '', error: 'Mobile number contains invalid characters.' };
  }

  let compact = trimmed.replace(/[\s\-()]/g, '');
  if (compact.startsWith('+')) {
    if (!compact.startsWith('+91')) {
      return { valid: false, value: '', error: 'Only Indian mobile numbers (+91 or 10 digits) are accepted.' };
    }
    compact = compact.slice(3);
  } else if (compact.length === 12 && compact.startsWith('91')) {
    compact = compact.slice(2);
  }

  if (!/^[6-9]\d{9}$/.test(compact)) {
    return {
      valid: false,
      value: '',
      error: 'Enter a valid 10-digit Indian mobile number starting with 6, 7, 8, or 9 (optional +91 or 91).',
    };
  }

  if (/^(\d)\1{9}$/.test(compact)) {
    return { valid: false, value: '', error: 'Please enter a valid active mobile number.' };
  }

  return { valid: true, value: `+91${compact}`, error: null };
}

function validateAndNormalizeEmail(raw) {
  if (typeof raw !== 'string') {
    return { valid: false, value: '', error: 'Valid email address is required.' };
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized.length > 254 || !EMAIL_PATTERN.test(normalized)) {
    return { valid: false, value: '', error: 'Please enter a valid email address.' };
  }

  const atIndex = normalized.indexOf('@');
  const local = normalized.slice(0, atIndex);
  const domain = normalized.slice(atIndex + 1);

  if (
    !local ||
    local.length > 64 ||
    local.startsWith('.') ||
    local.endsWith('.') ||
    local.includes('..') ||
    domain.includes('..')
  ) {
    return { valid: false, value: '', error: 'Please enter a valid email address.' };
  }

  const labels = domain.split('.');
  const tld = labels[labels.length - 1];
  if (
    labels.length < 2 ||
    !/^[a-z]{2,}$/i.test(tld) ||
    labels.some((label) => !label || label.startsWith('-') || label.endsWith('-'))
  ) {
    return { valid: false, value: '', error: 'Please enter a valid email address.' };
  }

  if (domain === 'rishihood.edu.in' || domain.endsWith('.rishihood.edu.in')) {
    return {
      valid: false,
      value: '',
      error: 'Please use your personal email address instead of your Rishihood college email.',
    };
  }

  return { valid: true, value: normalized, error: null };
}

module.exports = {
  validateAndNormalizeIndianMobile,
  validateAndNormalizeEmail,
};
