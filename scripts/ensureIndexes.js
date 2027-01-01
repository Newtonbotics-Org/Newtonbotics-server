#!/usr/bin/env node
/**
 * Idempotent production index rollout script.
 * Usage:
 *   MONGODB_URI="mongodb+srv://..." node scripts/ensureIndexes.js [--dry-run]
 *
 * Production runs with mongoose autoIndex=false by default so index builds
 * never block application startup unexpectedly. Run this script explicitly
 * during a maintenance window to detect any duplicate keys and create missing
 * indexes safely without dropping existing indexes.
 */
require('dotenv').config();
const mongoose = require('mongoose');
const path = require('path');
const fs = require('fs');

async function detectUniqueDuplicates(model, keyFields) {
  const match = {};
  for (const field of Object.keys(keyFields)) {
    match[field] = { $exists: true, $ne: null };
  }
  const groupId = {};
  for (const field of Object.keys(keyFields)) {
    groupId[field] = `$${field}`;
  }
  const dupes = await model.collection
    .aggregate([
      { $match: match },
      { $group: { _id: groupId, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $limit: 5 },
    ])
    .toArray();
  return dupes;
}

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error('MONGODB_URI is required.');
    process.exit(1);
  }

  await mongoose.connect(uri, {
    maxPoolSize: 2,
    serverSelectionTimeoutMS: 10000,
    autoIndex: false,
  });

  const modelsDir = path.join(__dirname, '../src/models');
  for (const file of fs.readdirSync(modelsDir)) {
    if (file.endsWith('.js')) {
      require(path.join(modelsDir, file));
    }
  }

  const results = [];
  const duplicateErrors = [];

  for (const [name, model] of Object.entries(mongoose.models)) {
    const schemaIndexes = model.schema.indexes();
    const uniqueIndexes = schemaIndexes.filter(([, opts]) => opts && opts.unique);

    for (const [fields] of uniqueIndexes) {
      const dupes = await detectUniqueDuplicates(model, fields);
      if (dupes.length > 0) {
        duplicateErrors.push({ model: name, fields, sampleDuplicates: dupes });
      }
    }

    if (dryRun) {
      const existing = await model.collection.indexes().catch(() => []);
      results.push({
        model: name,
        definedIndexes: schemaIndexes.length,
        existingIndexes: existing.length,
        action: 'dry-run',
      });
    } else if (duplicateErrors.length === 0) {
      await model.createIndexes();
      results.push({ model: name, definedIndexes: schemaIndexes.length, action: 'created/verified' });
    }
  }

  if (duplicateErrors.length > 0) {
    console.error(JSON.stringify({ dryRun, duplicateErrors }, null, 2));
    await mongoose.disconnect();
    process.exit(2);
  }

  console.log(JSON.stringify({ dryRun, models: results }, null, 2));
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error('Index rollout failed:', err);
  process.exit(1);
});
