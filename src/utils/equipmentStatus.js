const MANUAL_EQUIPMENT_STATUSES = new Set(['maintenance', 'retired']);

/**
 * Derive synchronized Equipment.status from quantities unless manually set to
 * maintenance or retired.
 */
function computeEquipmentStatus(currentQuantity, minQuantity = 0, currentStatus = 'available') {
  if (MANUAL_EQUIPMENT_STATUSES.has(currentStatus)) {
    return currentStatus;
  }

  const qty = Math.max(0, Number(currentQuantity || 0));
  const minQty = Math.max(0, Number(minQuantity || 0));

  if (qty <= 0) {
    return 'out_of_stock';
  }
  if (minQty > 0 && qty <= minQty) {
    return 'low_stock';
  }
  return 'available';
}

module.exports = {
  MANUAL_EQUIPMENT_STATUSES,
  computeEquipmentStatus,
};
