/**
 * Pick only allowlisted, defined own-properties from a source object.
 * Prevents mass assignment of server-managed or protected fields.
 */
function pickFields(source, allowedFields) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return {};
  }

  const result = {};
  for (const field of allowedFields) {
    if (Object.prototype.hasOwnProperty.call(source, field) && source[field] !== undefined) {
      result[field] = source[field];
    }
  }
  return result;
}

module.exports = { pickFields };
