const path = require('path');

const EXECUTABLE_PREFIXES = [
  Buffer.from([0x4d, 0x5a]), // MZ (Windows PE/EXE/DLL)
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]), // ELF
  Buffer.from([0x23, 0x21]), // #! shebang
];

const UPLOAD_PROFILES = {
  profile_image: {
    maxBytes: 5 * 1024 * 1024,
    allowedExtensions: new Set(['.jpg', '.jpeg', '.png', '.webp']),
    allowedMimes: new Set(['image/jpeg', 'image/png', 'image/webp']),
  },
  general_image: {
    maxBytes: 10 * 1024 * 1024,
    allowedExtensions: new Set(['.jpg', '.jpeg', '.png', '.webp']),
    allowedMimes: new Set(['image/jpeg', 'image/png', 'image/webp']),
  },
  project_document: {
    maxBytes: 10 * 1024 * 1024,
    allowedExtensions: new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.md']),
    allowedMimes: new Set([
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'text/plain',
      'text/markdown',
    ]),
  },
  fabrication_model: {
    maxBytes: 25 * 1024 * 1024,
    allowedExtensions: new Set(['.stl', '.obj', '.3mf', '.step', '.stp']),
    allowedMimes: new Set([
      'model/stl',
      'application/sla',
      'application/vnd.ms-pki.stl',
      'model/obj',
      'text/plain',
      'application/octet-stream',
      'model/3mf',
    ]),
  },
};

function sanitizeFilename(rawName) {
  const base = path.basename(String(rawName || 'upload'));
  const ext = path.extname(base).toLowerCase().replace(/[^.a-z0-9]/g, '');
  const stem = path
    .basename(base, path.extname(base))
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '_')
    .slice(0, 80) || 'file';
  return `${stem}${ext}`;
}

function hasUnsafePathOrName(rawName) {
  const str = String(rawName || '');
  return !str || str.includes('\0') || str.includes('..') || str.includes('/') || str.includes('\\');
}

function startsWithBytes(buf, prefix) {
  return buf.length >= prefix.length && buf.subarray(0, prefix.length).equals(prefix);
}

function isWebP(buf) {
  return (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  );
}

function isValidStl(buf) {
  if (buf.length >= 84) {
    const triCount = buf.readUInt32LE(80);
    if (84 + triCount * 50 === buf.length) {
      return true;
    }
  }
  const head = buf.subarray(0, 512).toString('utf8').trimStart();
  return /^solid\b/i.test(head) && /facet\s+normal/i.test(buf.subarray(0, 4096).toString('utf8'));
}

function isValidObj(buf) {
  if (buf.includes(0x00)) return false;
  const sample = buf.subarray(0, 4096).toString('utf8');
  if (/<script|<svg|<html/i.test(sample)) return false;
  return /^(?:#.*|\s*|v\s+|vn\s+|vt\s+|f\s+|o\s+|g\s+|mtllib\s+|usemtl\s+)/im.test(sample);
}

function detectAndVerifyContent(ext, buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return false;
  if (EXECUTABLE_PREFIXES.some((sig) => startsWithBytes(buffer, sig))) return false;

  const sampleText = buffer.subarray(0, 1024).toString('utf8');
  if (/<svg[\s>]|<script[\s>]/i.test(sampleText)) return false;

  switch (ext) {
    case '.jpg':
    case '.jpeg':
      return startsWithBytes(buffer, Buffer.from([0xff, 0xd8, 0xff]));
    case '.png':
      return startsWithBytes(buffer, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case '.webp':
      return isWebP(buffer);
    case '.pdf':
      return startsWithBytes(buffer, Buffer.from('%PDF-', 'ascii'));
    case '.stl':
      return isValidStl(buffer);
    case '.obj':
      return isValidObj(buffer);
    case '.docx':
    case '.xlsx':
    case '.pptx':
    case '.3mf': {
      if (!startsWithBytes(buffer, Buffer.from([0x50, 0x4b, 0x03, 0x04]))) return false;
      const zipText = buffer.toString('latin1');
      if (!zipText.includes('[Content_Types].xml')) return false;
      if (ext === '.docx') return zipText.includes('word/');
      if (ext === '.xlsx') return zipText.includes('xl/');
      if (ext === '.pptx') return zipText.includes('ppt/');
      if (ext === '.3mf') return zipText.includes('3D/') || zipText.includes('3dmodel.model');
      return false;
    }
    case '.txt':
    case '.md':
      return !buffer.includes(0x00);
    default:
      return true;
  }
}

function validateUploadedBuffer({ buffer, originalName, mimeType, profile = 'general_image' }) {
  const cfg = UPLOAD_PROFILES[profile] || UPLOAD_PROFILES.general_image;
  if (hasUnsafePathOrName(originalName)) {
    return { valid: false, status: 400, code: 'INVALID_FILENAME', message: 'Unsafe filename rejected.' };
  }
  const ext = path.extname(String(originalName || '')).toLowerCase();
  if (!cfg.allowedExtensions.has(ext) || (mimeType && !cfg.allowedMimes.has(String(mimeType).toLowerCase()))) {
    return {
      valid: false,
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      message: `Unsupported file type. Allowed: ${Array.from(cfg.allowedExtensions).join(', ')}`,
    };
  }
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { valid: false, status: 400, code: 'EMPTY_FILE', message: 'Uploaded file is empty.' };
  }
  if (buffer.length > cfg.maxBytes) {
    return {
      valid: false,
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
      message: `File exceeds maximum allowed size (${Math.round(cfg.maxBytes / (1024 * 1024))} MB).`,
    };
  }
  if (!detectAndVerifyContent(ext, buffer)) {
    return {
      valid: false,
      status: 415,
      code: 'FILE_SIGNATURE_MISMATCH',
      message: 'File content does not match the declared format or contains disallowed active content.',
    };
  }

  return {
    valid: true,
    status: 200,
    sanitizedName: sanitizeFilename(originalName),
  };
}

module.exports = {
  UPLOAD_PROFILES,
  sanitizeFilename,
  hasUnsafePathOrName,
  detectAndVerifyContent,
  validateUploadedBuffer,
};
