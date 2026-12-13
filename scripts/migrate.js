/* eslint-disable no-console */
const mongoose = require('mongoose');
require('dotenv').config();

const Equipment = require('../src/models/Equipment');
const InventoryAudit = require('../src/models/InventoryAudit');
const DecommissionRequest = require('../src/models/DecommissionRequest');
const Reimbursement = require('../src/models/Reimbursement');
const InventoryTransfer = require('../src/models/InventoryTransfer');
const ComponentRequest = require('../src/models/ComponentRequest');
const FabricationOrder = require('../src/models/FabricationOrder');
const PrintingColour = require('../src/models/PrintingColour');
const BudgetAccount = require('../src/models/BudgetAccount');
const BudgetTransaction = require('../src/models/BudgetTransaction');
const { normalizeStorageLocation } = require('../src/config/inventoryLocations');

async function runMigration({ dryRun = false } = {}) {
  const equipmentList = await Equipment.find({});
  let updatedEquipment = 0;

  for (const item of equipmentList) {
    let changed = false;

    if (!item.condition) {
      if (item.status === 'maintenance') item.condition = 'needs_repair';
      else if (item.status === 'retired') item.condition = 'decommissioned';
      else item.condition = 'good';
      changed = true;
    }

    if (!item.safetyTag) {
      item.safetyTag = 'none';
      changed = true;
    }

    if (!Array.isArray(item.safetyTags)) {
      item.safetyTags = item.safetyTag && item.safetyTag !== 'none' ? [item.safetyTag] : [];
      changed = true;
    }

    if (item.unitValue == null && typeof item.purchasePrice === 'number') {
      item.unitValue = item.purchasePrice;
      changed = true;
    }

    const normalizedLocation = normalizeStorageLocation(item.location);
    if (item.location !== normalizedLocation) {
      item.location = normalizedLocation;
      changed = true;
    }

    if (changed) {
      updatedEquipment += 1;
      if (!dryRun) {
        await item.save();
      }
    }
  }

  if (!dryRun) {
    await Promise.all([
      Equipment.syncIndexes(),
      InventoryAudit.syncIndexes(),
      DecommissionRequest.syncIndexes(),
      Reimbursement.syncIndexes(),
      InventoryTransfer.syncIndexes(),
      ComponentRequest.syncIndexes(),
      FabricationOrder.syncIndexes(),
      PrintingColour.syncIndexes(),
      BudgetAccount.syncIndexes(),
      BudgetTransaction.syncIndexes(),
    ]);
  }

  return {
    scannedEquipment: equipmentList.length,
    updatedEquipment,
    dryRun,
  };
}

if (require.main === module) {
  const mongoUri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/newtonbotics';
  const dryRun = process.argv.includes('--dry-run');
  mongoose
    .connect(mongoUri)
    .then(() => runMigration({ dryRun }))
    .then((summary) => {
      console.log('Migration complete:', JSON.stringify(summary));
      return mongoose.disconnect();
    })
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}

module.exports = { runMigration };
