const STORAGE_LOCATIONS = Object.freeze([
  'Main Lab — Rack A (Electronics)',
  'Main Lab — Rack B (Sensors & Actuators)',
  'Main Lab — Rack C (Motors & Mechanical)',
  'Power & Battery Cabinet (LiPo / HV)',
  'Fabrication & 3D Printing Bay',
  'Robotics Assembly Workbench',
  'Storage Room — Heavy Equipment',
  'Other / Unassigned',
]);

const LEGACY_LOCATION_MAP = Object.freeze({
  drone: 'Main Lab — Rack C (Motors & Mechanical)',
  drones: 'Main Lab — Rack C (Motors & Mechanical)',
  electronics: 'Main Lab — Rack A (Electronics)',
  sensors: 'Main Lab — Rack B (Sensors & Actuators)',
  motors: 'Main Lab — Rack C (Motors & Mechanical)',
  battery: 'Power & Battery Cabinet (LiPo / HV)',
  batteries: 'Power & Battery Cabinet (LiPo / HV)',
  '3d printing': 'Fabrication & 3D Printing Bay',
  fabrication: 'Fabrication & 3D Printing Bay',
  workbench: 'Robotics Assembly Workbench',
  storage: 'Storage Room — Heavy Equipment',
});

function normalizeStorageLocation(raw) {
  if (!raw || typeof raw !== 'string') return 'Other / Unassigned';
  const trimmed = raw.trim();
  if (!trimmed) return 'Other / Unassigned';
  if (STORAGE_LOCATIONS.includes(trimmed)) return trimmed;
  const mapped = LEGACY_LOCATION_MAP[trimmed.toLowerCase()];
  return mapped || trimmed;
}

const SAFETY_TAG_RULES = Object.freeze({
  lithium: {
    label: 'Lithium Battery',
    rules: [
      'Inspect LiPo/Lithium cells for swelling, puncture, or damaged leads before use.',
      'Charge only inside a fireproof LiPo bag under supervision; never leave charging unattended.',
      'Store in the Power & Battery Cabinet at storage voltage (3.8V/cell) away from heat.',
    ],
  },
  high_voltage: {
    label: 'High Voltage',
    rules: [
      'Verify insulation, polarity, and emergency kill-switch before energizing.',
      'Use insulated tools and rated PPE; never work on live high-voltage circuits alone.',
      'Discharge capacitors completely before disconnecting or returning equipment.',
    ],
  },
  chemical: {
    label: 'Chemical Hazard',
    rules: [
      'Wear safety goggles and chemical-resistant gloves when handling.',
      'Use only in a well-ventilated area and keep containers tightly sealed after use.',
      'Follow lab spill-containment procedures and do not dispose in regular trash.',
    ],
  },
});

module.exports = {
  STORAGE_LOCATIONS,
  LEGACY_LOCATION_MAP,
  SAFETY_TAG_RULES,
  normalizeStorageLocation,
};
