const SUBROLE_ALIASES = Object.freeze({
  inventory_management: 'inventory_manager',
});

const FULL_ACCESS_SUBROLES = new Set(['lab_president', 'lab_vice_president']);

const HIDDEN_SUBROLES = new Set(['fabrication_manager']);

const ADMIN_ROLE_PAGE_MATRIX = Object.freeze({
  lab_president: ['*'],
  lab_vice_president: ['*'],
  event_manager: ['dashboard', 'events', 'achievements', 'inventory', 'reimbursements'],
  project_manager: ['dashboard', 'achievements', 'projects', 'project_requests', 'project_inventory', 'reimbursements'],
  finance_manager: ['dashboard', 'inventory', 'project_inventory', 'orders', 'reimbursements', 'budget', 'project_requests'],
  social_media_manager: ['dashboard', 'events', 'news', 'achievements', 'media', 'contact'],
  inventory_manager: ['dashboard', 'events', 'inventory', 'project_inventory', 'project_requests'],
  fabrication_manager: ['dashboard', 'orders'],
});

function normalizeSubrole(value) {
  const normalized = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  return SUBROLE_ALIASES[normalized] || normalized;
}

function getNormalizedSubroles(user) {
  if (!user || user.role !== 'team_member' || !Array.isArray(user.subroles)) {
    return [];
  }
  return user.subroles.map(normalizeSubrole).filter(Boolean);
}

function hasFullAdminAccess(user) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (Array.isArray(user.permissions) && user.permissions.includes('system:admin')) {
    return true;
  }
  return getNormalizedSubroles(user).some((subrole) => FULL_ACCESS_SUBROLES.has(subrole));
}

function hasAdminPagePermission(user, pageKey) {
  if (!user || !pageKey) return false;
  if (hasFullAdminAccess(user)) return true;

  const subroles = getNormalizedSubroles(user);
  for (const subrole of subroles) {
    const allowed = ADMIN_ROLE_PAGE_MATRIX[subrole];
    if (!Array.isArray(allowed)) continue;
    if (allowed.includes('*') || allowed.includes(pageKey)) {
      return true;
    }
  }
  return false;
}

function hasSubrole(user, target) {
  const normalizedTarget = normalizeSubrole(target);
  return getNormalizedSubroles(user).includes(normalizedTarget);
}

function isHiddenSubrole(value) {
  return HIDDEN_SUBROLES.has(normalizeSubrole(value));
}

function filterPublicSubroles(subroles) {
  if (!Array.isArray(subroles)) return [];
  return subroles.filter((item) => !isHiddenSubrole(item));
}

module.exports = {
  ADMIN_ROLE_PAGE_MATRIX,
  FULL_ACCESS_SUBROLES,
  HIDDEN_SUBROLES,
  normalizeSubrole,
  getNormalizedSubroles,
  hasFullAdminAccess,
  hasAdminPagePermission,
  hasSubrole,
  isHiddenSubrole,
  filterPublicSubroles,
};
