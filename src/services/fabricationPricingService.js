const PRINTING_RATES = Object.freeze({
  baseCharge: 50,
  perGramRate: 1.4,
  freeMinutes: 60,
  additionalMinuteRate: 0.3,
  freeColours: 1,
  additionalColourRate: 30,
});

const LASER_ENGRAVING_RATES = Object.freeze({
  fixedCharge: 80,
});

const DOOM_SPECIAL_RATES = Object.freeze({
  unitPrice: 499,
  maxQuantity: 5,
  productName: 'Doctor Doom Doomsday Mask',
  modelUrl: 'https://makerworld.com/en/models/3170381-dr-doom-mask-marvel-doctor-doom-cosplay-mask?from=search#profileId-3584343',
  estimatedPrepTime: '3–4 days',
});

function resolvePrintMinutes({ printTimeHours, printTimeMinutes, printHours, totalPrintMinutes }) {
  if (printTimeHours !== undefined || printTimeMinutes !== undefined) {
    const hours = Number(printTimeHours);
    const minutes = Number(printTimeMinutes);
    if (!Number.isInteger(hours) || hours < 0 || hours > 1000) {
      throw new Error('Estimated print hours must be a non-negative whole number');
    }
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 59) {
      throw new Error('Estimated print minutes must be a whole number between 0 and 59');
    }
    return {
      printTimeHours: hours,
      printTimeMinutes: minutes,
      totalPrintMinutes: hours * 60 + minutes,
    };
  }

  if (totalPrintMinutes !== undefined) {
    const total = Number(totalPrintMinutes);
    if (!Number.isInteger(total) || total < 0 || total > 60000) {
      throw new Error('Total print minutes must be a non-negative whole number');
    }
    return {
      printTimeHours: Math.floor(total / 60),
      printTimeMinutes: total % 60,
      totalPrintMinutes: total,
    };
  }

  if (printHours !== undefined && printHours !== null && printHours !== '') {
    const hours = Number(printHours);
    if (!Number.isFinite(hours) || hours < 0 || hours > 1000) {
      throw new Error('Estimated print time in hours must be a non-negative number');
    }
    const total = Math.round(hours * 60);
    return {
      printTimeHours: Math.floor(total / 60),
      printTimeMinutes: total % 60,
      totalPrintMinutes: total,
    };
  }

  throw new Error('Estimated print time (hours and minutes) is required');
}

/**
 * Round an exact INR amount to the nearest ₹10:
 * remainder below ₹5 rounds down; remainder of ₹5 or above rounds up.
 */
function roundToNearestTen(amount) {
  return Math.round(amount / 10) * 10;
}

/**
 * Calculate 3D printing quotation in INR.
 * First 60 minutes are free; every minute after 60 minutes is ₹0.30.
 * Complete exact total is rounded to the nearest ₹10.
 */
function calculate3DPrintingPrice({
  weightGrams,
  printTimeHours,
  printTimeMinutes,
  printHours,
  totalPrintMinutes,
  colourCount = 1,
}) {
  const weight = Number(weightGrams);
  const colours = Number(colourCount || 1);

  if (!Number.isFinite(weight) || weight <= 0) {
    throw new Error('Estimated weight in grams must be a positive number');
  }
  if (!Number.isInteger(colours) || colours < 1 || colours > 20) {
    throw new Error('Colour count must be an integer between 1 and 20');
  }

  const resolvedTime = resolvePrintMinutes({
    printTimeHours,
    printTimeMinutes,
    printHours,
    totalPrintMinutes,
  });

  const totalMinutes = resolvedTime.totalPrintMinutes;
  const freeMinutes = PRINTING_RATES.freeMinutes;
  const billableMinutes = Math.max(0, totalMinutes - freeMinutes);
  const additionalColours = Math.max(0, colours - PRINTING_RATES.freeColours);

  const baseCharge = PRINTING_RATES.baseCharge;
  const weightCharge = Math.round(weight * PRINTING_RATES.perGramRate * 100) / 100;
  const timeCharge = Math.round(billableMinutes * PRINTING_RATES.additionalMinuteRate * 100) / 100;
  const colourCharge = additionalColours * PRINTING_RATES.additionalColourRate;
  const exactTotal = Math.round((baseCharge + weightCharge + timeCharge + colourCharge) * 100) / 100;
  const total = roundToNearestTen(exactTotal);

  return {
    baseCharge,
    weightCharge,
    timeCharge,
    colourCharge,
    fixedCharge: 0,
    totalMinutes,
    freeMinutes,
    billableMinutes,
    printTimeHours: resolvedTime.printTimeHours,
    printTimeMinutes: resolvedTime.printTimeMinutes,
    exactTotal,
    total,
  };
}

function isValidHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function calculateLaserEngravingPrice(engravingImages = []) {
  if (!Array.isArray(engravingImages) || engravingImages.length === 0) {
    return {
      items: [],
      totalQuantity: 1,
      baseCharge: 0,
      weightCharge: 0,
      timeCharge: 0,
      colourCharge: 0,
      fixedCharge: LASER_ENGRAVING_RATES.fixedCharge,
      total: LASER_ENGRAVING_RATES.fixedCharge,
    };
  }

  let totalQuantity = 0;
  const items = engravingImages.map((entry, idx) => {
    const imageUrl = typeof entry?.imageUrl === 'string' ? entry.imageUrl.trim() : '';
    const fileName = typeof entry?.fileName === 'string' ? entry.fileName.trim() : '';
    const quantity = Number(entry?.quantity);

    if (!isValidHttpUrl(imageUrl)) {
      throw new Error(`Engraving image #${idx + 1} must have a valid HTTP(S) URL`);
    }
    if (!fileName) {
      throw new Error(`Engraving image #${idx + 1} must include a file name`);
    }
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
      throw new Error(`Quantity for "${fileName}" must be a positive integer between 1 and 1000`);
    }

    const unitPrice = LASER_ENGRAVING_RATES.fixedCharge;
    const lineTotal = quantity * unitPrice;
    totalQuantity += quantity;

    return {
      imageUrl,
      fileName: fileName.slice(0, 255),
      quantity,
      unitPrice,
      lineTotal,
    };
  });

  const total = totalQuantity * LASER_ENGRAVING_RATES.fixedCharge;
  return {
    items,
    totalQuantity,
    baseCharge: 0,
    weightCharge: 0,
    timeCharge: 0,
    colourCharge: 0,
    fixedCharge: total,
    total,
  };
}

function calculateDoomSpecialPrice(quantity = 1) {
  const qty = Number(quantity ?? 1);
  if (!Number.isInteger(qty) || qty < 1 || qty > DOOM_SPECIAL_RATES.maxQuantity) {
    throw new Error(`Quantity for Doom Special must be a whole number between 1 and ${DOOM_SPECIAL_RATES.maxQuantity}`);
  }
  const total = qty * DOOM_SPECIAL_RATES.unitPrice;
  return {
    quantity: qty,
    unitPrice: DOOM_SPECIAL_RATES.unitPrice,
    baseCharge: 0,
    weightCharge: 0,
    timeCharge: 0,
    colourCharge: 0,
    fixedCharge: total,
    total,
  };
}

function calculateOrderQuotation({
  serviceType,
  weightGrams,
  printTimeHours,
  printTimeMinutes,
  printHours,
  totalPrintMinutes,
  colourCount = 1,
  engravingImages = [],
  quantity = 1,
}) {
  if (serviceType === 'doom_special') {
    const doom = calculateDoomSpecialPrice(quantity);
    return {
      baseCharge: doom.baseCharge,
      weightCharge: doom.weightCharge,
      timeCharge: doom.timeCharge,
      colourCharge: doom.colourCharge,
      fixedCharge: doom.fixedCharge,
      total: doom.total,
    };
  }
  if (serviceType === 'laser_engraving') {
    const engraving = calculateLaserEngravingPrice(engravingImages);
    return {
      baseCharge: engraving.baseCharge,
      weightCharge: engraving.weightCharge,
      timeCharge: engraving.timeCharge,
      colourCharge: engraving.colourCharge,
      fixedCharge: engraving.fixedCharge,
      total: engraving.total,
    };
  }
  if (serviceType === '3d_printing') {
    return calculate3DPrintingPrice({
      weightGrams,
      printTimeHours,
      printTimeMinutes,
      printHours,
      totalPrintMinutes,
      colourCount,
    });
  }
  throw new Error('Unsupported service type');
}

function getRateCard() {
  return {
    currency: 'INR',
    roundingPolicy:
      'First 60 minutes of print time are free; every additional minute is ₹0.30 without rounding up to the hour; final total is rounded to the nearest ₹10 (remainder below ₹5 rounds down, ₹5 or above rounds up).',
    printing: { ...PRINTING_RATES },
    laserEngraving: { ...LASER_ENGRAVING_RATES },
    doomSpecial: { ...DOOM_SPECIAL_RATES },
  };
}

module.exports = {
  PRINTING_RATES,
  LASER_ENGRAVING_RATES,
  DOOM_SPECIAL_RATES,
  calculate3DPrintingPrice,
  calculateLaserEngravingPrice,
  calculateDoomSpecialPrice,
  calculateOrderQuotation,
  getRateCard,
  roundToNearestTen,
};
