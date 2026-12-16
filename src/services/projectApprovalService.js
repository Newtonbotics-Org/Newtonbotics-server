const mongoose = require('mongoose');
const ProjectRequest = require('../models/ProjectRequest');
const Project = require('../models/Project');
const User = require('../models/User');
const notificationService = require('./notificationService');
const { sendProjectRequestStatusEmail } = require('./emailService');
const { getNormalizedSubroles, normalizeSubrole } = require('../config/adminPermissions');
const {
  authorizationErrorHandler,
  notFoundErrorHandler,
  validationErrorHandler,
} = require('../middleware/errorHandler');

const REQUEST_TYPES = ['project', 'startup'];

const WORKFLOW_STATUSES = Object.freeze({
  STAGE_1: 'pending_project_manager',
  STAGE_2: 'pending_finance_and_inventory',
  STAGE_3: 'pending_presidential_approval',
  APPROVED: 'approved',
  REJECTED: 'rejected',
});

const ROLE_CONFIG = Object.freeze({
  project_manager: { slot: 'projectManager', stage: 1, label: 'Project Manager' },
  finance_manager: { slot: 'financeManager', stage: 2, label: 'Finance Manager' },
  inventory_manager: { slot: 'inventoryManager', stage: 2, label: 'Inventory Manager' },
  lab_president: { slot: 'labPresident', stage: 3, label: 'Lab President' },
  lab_vice_president: { slot: 'labVicePresident', stage: 3, label: 'Lab Vice President' },
});

const STAGE_ROLES = Object.freeze({
  1: ['project_manager'],
  2: ['finance_manager', 'inventory_manager'],
  3: ['lab_president', 'lab_vice_president'],
});

function createConflictError(message) {
  const err = new Error(message);
  err.statusCode = 409;
  err.isOperational = true;
  return err;
}

function getRefId(ref) {
  if (!ref) return '';
  if (typeof ref === 'object' && ref._id) return String(ref._id);
  return String(ref);
}

function actorDisplayName(user) {
  if (!user) return 'Approver';
  return (
    [user.firstName, user.lastName].filter(Boolean).join(' ').trim() ||
    user.fullName ||
    user.email ||
    'Approver'
  );
}

/**
 * Extract normalized approval subroles for a user.
 * Plain `admin` has oversight/viewing access only and does not bypass stage roles
 * unless the user also holds the explicit stage subrole.
 */
function getUserApprovalRoles(user) {
  if (!user) return [];
  const roles = new Set();
  for (const subrole of getNormalizedSubroles(user)) {
    if (ROLE_CONFIG[subrole]) roles.add(subrole);
  }
  if (Array.isArray(user.subroles)) {
    for (const raw of user.subroles) {
      const normalized = normalizeSubrole(raw);
      if (ROLE_CONFIG[normalized]) roles.add(normalized);
    }
  }
  const directRole = normalizeSubrole(user.role);
  if (ROLE_CONFIG[directRole]) roles.add(directRole);
  return Array.from(roles);
}

function resolveEffectiveStage(projectRequest) {
  if (!projectRequest) return null;
  if (projectRequest.status === WORKFLOW_STATUSES.APPROVED || projectRequest.status === WORKFLOW_STATUSES.REJECTED) {
    return null;
  }
  if (projectRequest.status === WORKFLOW_STATUSES.STAGE_1 || projectRequest.status === 'pending' || projectRequest.status === 'under_review') {
    return 1;
  }
  if (projectRequest.status === WORKFLOW_STATUSES.STAGE_2) return 2;
  if (projectRequest.status === WORKFLOW_STATUSES.STAGE_3) return 3;
  if ([1, 2, 3].includes(projectRequest.currentStage)) return projectRequest.currentStage;
  return null;
}

function isSelfApproval(projectRequest, user) {
  const submitterId = getRefId(projectRequest?.submittedBy);
  const actorId = String(user?._id || user?.id || '');
  return Boolean(submitterId && actorId && submitterId === actorId);
}

function getPendingSlotsForStage(projectRequest, stage) {
  const roles = STAGE_ROLES[stage] || [];
  const approvals = projectRequest?.approvals || {};
  return roles.filter((role) => {
    const slot = ROLE_CONFIG[role].slot;
    const decision = approvals[slot];
    return !decision || decision.status === 'pending';
  });
}

function getActionableRolesForRequest(projectRequest, user) {
  const stage = resolveEffectiveStage(projectRequest);
  if (!stage) return [];
  if (isSelfApproval(projectRequest, user)) return [];
  const userRoles = getUserApprovalRoles(user);
  const pendingRoles = getPendingSlotsForStage(projectRequest, stage);
  return pendingRoles.filter((role) => userRoles.includes(role));
}

function selectTargetRole({ projectRequest, user, requestedRole }) {
  const stage = resolveEffectiveStage(projectRequest);
  if (!stage) return { error: createConflictError(`Request is already ${projectRequest.status} and cannot be modified.`) };

  const userRoles = getUserApprovalRoles(user);
  const stageRoles = STAGE_ROLES[stage] || [];
  const matchingStageRoles = stageRoles.filter((r) => userRoles.includes(r));

  if (matchingStageRoles.length === 0) {
    return {
      error: authorizationErrorHandler(
        `Access denied. Stage ${stage} requires ${stageRoles.map((r) => ROLE_CONFIG[r].label).join(' / ')}.`
      ),
    };
  }

  if (isSelfApproval(projectRequest, user)) {
    return {
      error: authorizationErrorHandler(
        'Self-approval is not permitted. Another authorized approver or escalation is required.'
      ),
    };
  }

  if (requestedRole) {
    const normalized = normalizeSubrole(requestedRole);
    if (!matchingStageRoles.includes(normalized)) {
      return {
        error: authorizationErrorHandler(
          `You are not authorized to act as ${requestedRole} at Stage ${stage}.`
        ),
      };
    }
    const slot = ROLE_CONFIG[normalized].slot;
    const slotStatus = projectRequest.approvals?.[slot]?.status || 'pending';
    if (slotStatus !== 'pending') {
      return {
        error: createConflictError(
          `${ROLE_CONFIG[normalized].label} has already recorded a "${slotStatus}" decision for this request.`
        ),
      };
    }
    return { role: normalized, stage, ...ROLE_CONFIG[normalized] };
  }

  const pendingMatching = matchingStageRoles.filter((role) => {
    const slot = ROLE_CONFIG[role].slot;
    return (projectRequest.approvals?.[slot]?.status || 'pending') === 'pending';
  });

  if (pendingMatching.length === 0) {
    return {
      error: createConflictError('Your approval decision for this stage has already been recorded.'),
    };
  }

  const chosen = pendingMatching[0];
  return { role: chosen, stage, ...ROLE_CONFIG[chosen] };
}

async function runWithOptionalTransaction(fn) {
  const session = await mongoose.startSession();
  try {
    let result;
    try {
      await session.withTransaction(async () => {
        result = await fn(session);
      });
      return result;
    } catch (err) {
      const msg = String(err?.message || '');
      if (
        msg.includes('Transaction numbers are only allowed on a replica set member') ||
        msg.includes('sessions are not supported')
      ) {
        return fn(null);
      }
      throw err;
    }
  } finally {
    await session.endSession();
  }
}

async function findUsersBySubrole(subrole) {
  const queryRoles = subrole === 'inventory_manager' ? ['inventory_manager', 'inventory_management'] : [subrole];
  return User.find({
    isActive: true,
    $or: [{ subroles: { $in: queryRoles } }, { role: { $in: queryRoles } }],
  })
    .select('_id email firstName lastName')
    .lean();
}

async function safeNotifyUsers(userIds, payload) {
  const uniqueIds = Array.from(new Set(userIds.filter(Boolean).map((id) => String(id))));
  await Promise.allSettled(
    uniqueIds.map((userId) =>
      notificationService.createAndSendNotification({
        userId,
        ...payload,
      })
    )
  );
}

async function notifyOnRequestSubmitted(projectRequest) {
  try {
    const managers = await findUsersBySubrole('project_manager');
    const typeLabel = projectRequest.requestType === 'startup' ? 'Startup' : 'Project';
    await safeNotifyUsers(
      managers.map((u) => u._id),
      {
        title: `New ${typeLabel} Request Awaiting Stage 1 Review`,
        message: `"${projectRequest.title}" has been submitted for Project Manager approval.`,
        type: 'project_update',
        category: 'projects',
        priority: 'medium',
        actionUrl: `/project-requests/${projectRequest._id}`,
        relatedEntity: { entityType: 'project', entityId: projectRequest._id },
      }
    );
  } catch (_) {
    // non-fatal notification
  }
}

async function notifyOnStageProgress({ projectRequest, stage, roleLabel, nextStatus, nextStage, createdProject }) {
  try {
    const submitterId = getRefId(projectRequest.submittedBy);
    const typeLabel = projectRequest.requestType === 'startup' ? 'Startup' : 'Project';

    if (nextStatus === WORKFLOW_STATUSES.APPROVED) {
      if (submitterId) {
        await safeNotifyUsers([submitterId], {
          title: `${typeLabel} Approved & Published`,
          message: `"${projectRequest.title}" received all 5 required approvals and is now published.`,
          type: 'project_update',
          category: 'projects',
          priority: 'high',
          actionUrl: createdProject ? `/Projects/${createdProject._id}` : '/my-activity',
          relatedEntity: { entityType: 'project', entityId: createdProject?._id || projectRequest._id },
        });
        const submitter = await User.findById(submitterId);
        if (submitter?.email) {
          await sendProjectRequestStatusEmail({
            request: typeof projectRequest.toObject === 'function' ? projectRequest.toObject() : projectRequest,
            newStatus: 'approved',
            recipientEmail: submitter.email,
          });
        }
      }
      return;
    }

    // Notify submitter of stage approval progress
    if (submitterId) {
      await safeNotifyUsers([submitterId], {
        title: `${typeLabel} Request Stage ${stage} Update`,
        message: `${roleLabel} approved "${projectRequest.title}".`,
        type: 'project_update',
        category: 'projects',
        priority: 'medium',
        actionUrl: '/my-activity',
        relatedEntity: { entityType: 'project', entityId: projectRequest._id },
      });
    }

    // Notify approvers for the current or next stage
    if (nextStage && nextStage !== stage) {
      const nextApprovers = (await Promise.all((STAGE_ROLES[nextStage] || []).map(findUsersBySubrole))).flat();
      await safeNotifyUsers(
        nextApprovers.map((u) => u._id).filter((id) => String(id) !== submitterId),
        {
          title: `${typeLabel} Request Ready for Stage ${nextStage} Review`,
          message: `"${projectRequest.title}" has reached Stage ${nextStage} and awaits your approval.`,
          type: 'project_update',
          category: 'projects',
          priority: 'medium',
          actionUrl: `/project-requests/${projectRequest._id}`,
          relatedEntity: { entityType: 'project', entityId: projectRequest._id },
        }
      );
    } else if (nextStage === stage) {
      const remainingRoles = getPendingSlotsForStage(projectRequest, stage);
      const peers = (await Promise.all(remainingRoles.map(findUsersBySubrole))).flat();
      await safeNotifyUsers(
        peers.map((u) => u._id).filter((id) => String(id) !== submitterId),
        {
          title: `${typeLabel} Request Pending Co-Approval`,
          message: `${roleLabel} approved "${projectRequest.title}". Your Stage ${stage} approval is still required.`,
          type: 'project_update',
          category: 'projects',
          priority: 'medium',
          actionUrl: `/project-requests/${projectRequest._id}`,
          relatedEntity: { entityType: 'project', entityId: projectRequest._id },
        }
      );
    }
  } catch (_) {
    // non-fatal notification
  }
}

async function notifyOnRejection({ projectRequest, roleLabel, stage, reason }) {
  try {
    const submitterId = getRefId(projectRequest.submittedBy);
    const typeLabel = projectRequest.requestType === 'startup' ? 'Startup' : 'Project';
    if (submitterId) {
      await safeNotifyUsers([submitterId], {
        title: `${typeLabel} Request Rejected at Stage ${stage}`,
        message: `"${projectRequest.title}" was rejected by ${roleLabel}. Reason: ${reason}`,
        type: 'project_update',
        category: 'projects',
        priority: 'high',
        actionUrl: '/my-activity',
        relatedEntity: { entityType: 'project', entityId: projectRequest._id },
      });
      const submitter = await User.findById(submitterId);
      if (submitter?.email) {
        await sendProjectRequestStatusEmail({
          request: typeof projectRequest.toObject === 'function' ? projectRequest.toObject() : projectRequest,
          newStatus: 'rejected',
          recipientEmail: submitter.email,
        });
      }
    }
  } catch (_) {
    // non-fatal notification
  }
}

async function buildTeamMembersFromRequest(projectRequest, session) {
  return Promise.all(
    (projectRequest.teamMembers || []).map(async (member) => {
      const q = User.findById(member.userId);
      const user = session && typeof q?.session === 'function' ? await q.session(session) : await q;
      if (!user) {
        throw new Error(`Team member ${member.userId} was not found`);
      }
      return {
        userId: member.userId,
        userName: `${user.firstName || ''} ${user.lastName || ''}`.trim() || user.email,
        role: member.proposedRole,
        skills: member.skills,
        responsibilities: member.responsibilities,
        contribution: member.contribution,
        timeCommitment: { hoursPerWeek: member.availabilityHoursPerWeek },
      };
    })
  );
}

async function approveProjectRequestStage({ requestId, user, requestedRole, reason = '', req = null }) {
  const actorId = user._id || user.id;
  const actorName = actorDisplayName(user);
  const trimmedReason = String(reason || '').trim();

  const outcome = await runWithOptionalTransaction(async (session) => {
    const findQuery = ProjectRequest.findOne({ _id: requestId, isDeleted: { $ne: true } });
    const projectRequest = session && typeof findQuery?.session === 'function'
      ? await findQuery.session(session)
      : await findQuery;
    if (!projectRequest) {
      throw notFoundErrorHandler('ProjectRequest');
    }

    const selection = selectTargetRole({ projectRequest, user, requestedRole });
    if (selection.error) {
      throw selection.error;
    }

    const { role, slot, stage, label } = selection;
    const now = new Date();
    const currentApprovals = projectRequest.approvals || {};
    const simulatedApprovals = {
      ...currentApprovals,
      [slot]: {
        status: 'approved',
        decidedBy: actorId,
        decidedByName: actorName,
        role,
        decidedAt: now,
        reason: trimmedReason,
      },
    };

    let nextStatus = projectRequest.status;
    let nextStage = stage;
    let isFinalApproval = false;

    if (stage === 1) {
      nextStatus = WORKFLOW_STATUSES.STAGE_2;
      nextStage = 2;
    } else if (stage === 2) {
      const financeOk = simulatedApprovals.financeManager?.status === 'approved';
      const inventoryOk = simulatedApprovals.inventoryManager?.status === 'approved';
      if (financeOk && inventoryOk) {
        nextStatus = WORKFLOW_STATUSES.STAGE_3;
        nextStage = 3;
      } else {
        nextStatus = WORKFLOW_STATUSES.STAGE_2;
        nextStage = 2;
      }
    } else if (stage === 3) {
      const presidentOk = simulatedApprovals.labPresident?.status === 'approved';
      const vpOk = simulatedApprovals.labVicePresident?.status === 'approved';
      if (presidentOk && vpOk) {
        nextStatus = WORKFLOW_STATUSES.APPROVED;
        nextStage = null;
        isFinalApproval = true;
      } else {
        nextStatus = WORKFLOW_STATUSES.STAGE_3;
        nextStage = 3;
      }
    }

    const updateFilter = {
      _id: projectRequest._id,
      isDeleted: { $ne: true },
      status: projectRequest.status,
      [`approvals.${slot}.status`]: { $in: ['pending', null] },
    };

    const historyEntry = {
      stage,
      role,
      action: 'approved',
      decidedBy: actorId,
      decidedByName: actorName,
      decidedAt: now,
      reason: trimmedReason,
    };

    const auditEntry = {
      action: isFinalApproval ? 'approved' : 'stage_approved',
      performedBy: actorId,
      performedAt: now,
      changes: {
        field: `approvals.${slot}`,
        oldValue: 'pending',
        newValue: 'approved',
      },
      reason: trimmedReason || `${label} approved Stage ${stage}`,
      ipAddress: req ? req.ip : null,
      userAgent: req ? req.get('User-Agent') : null,
      metadata: { stage, role, nextStatus, timestamp: now.toISOString() },
    };

    const setFields = {
      [`approvals.${slot}`]: {
        status: 'approved',
        decidedBy: actorId,
        decidedByName: actorName,
        role,
        decidedAt: now,
        reason: trimmedReason,
      },
      status: nextStatus,
      currentStage: nextStage,
      reviewedAt: now,
      reviewedBy: actorId,
    };
    if (isFinalApproval) {
      setFields.approvalDate = now;
    }

    let updated = await ProjectRequest.findOneAndUpdate(
      updateFilter,
      {
        $set: setFields,
        $push: {
          approvalHistory: historyEntry,
          auditTrail: auditEntry,
        },
      },
      { new: true, session: session || undefined }
    );

    if (!updated) {
      throw createConflictError('Approval conflicted with a concurrent update or was already recorded.');
    }

    let createdProject = null;
    if (isFinalApproval) {
      const existingProjectQuery = Project.findOne({ sourceProjectRequestId: updated._id });
      const existingProject = session && typeof existingProjectQuery?.session === 'function'
        ? await existingProjectQuery.session(session)
        : await existingProjectQuery;

      if (existingProject) {
        createdProject = existingProject;
      } else {
        const teamMembers = await buildTeamMembersFromRequest(updated, session);
        const project = new Project({
          sourceProjectRequestId: updated._id,
          requestType: updated.requestType || 'project',
          title: updated.title,
          description: updated.description,
          category: updated.category,
          status: updated.projectStatus || 'upcoming',
          priority: updated.priority || 'medium',
          difficulty: updated.difficulty || 'intermediate',
          startDate: updated.startDate,
          endDate: updated.endDate,
          budget: updated.budget ?? updated.budgetEstimate,
          estimatedHours: updated.estimatedHours,
          teamLeaderId: updated.submittedBy,
          mentorId: updated.mentorId,
          imageUrl: updated.imageUrl,
          videoUrl: updated.videoUrl,
          githubUrl: updated.githubUrl,
          documentationUrl: updated.documentationUrl,
          achievements: updated.achievements,
          tags: updated.tags,
          teamMembers,
          allTeamMembers: teamMembers.map((member) => ({
            userId: member.userId,
            name: member.userName,
            role: member.role,
            contribution: member.contribution,
          })),
        });
        createdProject = session ? await project.save({ session }) : await project.save();
      }

      if (!updated.projectId || String(updated.projectId) !== String(createdProject._id)) {
        updated = await ProjectRequest.findOneAndUpdate(
          { _id: updated._id },
          { $set: { projectId: createdProject._id } },
          { new: true, session: session || undefined }
        );
      }
    }

    return {
      request: updated,
      project: createdProject,
      stage,
      roleLabel: label,
      nextStatus,
      nextStage,
      isFinalApproval,
    };
  });

  await notifyOnStageProgress({
    projectRequest: outcome.request,
    stage: outcome.stage,
    roleLabel: outcome.roleLabel,
    nextStatus: outcome.nextStatus,
    nextStage: outcome.nextStage,
    createdProject: outcome.project,
  });

  return outcome;
}

async function rejectProjectRequestStage({ requestId, user, requestedRole, reason, req = null }) {
  const trimmedReason = String(reason || '').trim();
  if (trimmedReason.length < 3) {
    throw validationErrorHandler({
      array: () => [{ msg: 'A rejection reason of at least 3 characters is required.' }],
    });
  }

  const actorId = user._id || user.id;
  const actorName = actorDisplayName(user);

  const outcome = await runWithOptionalTransaction(async (session) => {
    const findQuery = ProjectRequest.findOne({ _id: requestId, isDeleted: { $ne: true } });
    const projectRequest = session && typeof findQuery?.session === 'function'
      ? await findQuery.session(session)
      : await findQuery;
    if (!projectRequest) {
      throw notFoundErrorHandler('ProjectRequest');
    }

    const selection = selectTargetRole({ projectRequest, user, requestedRole });
    if (selection.error) {
      throw selection.error;
    }

    const { role, slot, stage, label } = selection;
    const now = new Date();

    const updated = await ProjectRequest.findOneAndUpdate(
      {
        _id: projectRequest._id,
        isDeleted: { $ne: true },
        status: projectRequest.status,
      },
      {
        $set: {
          status: WORKFLOW_STATUSES.REJECTED,
          currentStage: null,
          reviewedAt: now,
          reviewedBy: actorId,
          reviewNotes: trimmedReason,
          [`approvals.${slot}`]: {
            status: 'rejected',
            decidedBy: actorId,
            decidedByName: actorName,
            role,
            decidedAt: now,
            reason: trimmedReason,
          },
          rejection: {
            rejectedBy: actorId,
            rejectedByName: actorName,
            rejectedByRole: role,
            stage,
            reason: trimmedReason,
            rejectedAt: now,
          },
        },
        $push: {
          approvalHistory: {
            stage,
            role,
            action: 'rejected',
            decidedBy: actorId,
            decidedByName: actorName,
            decidedAt: now,
            reason: trimmedReason,
          },
          auditTrail: {
            action: 'rejected',
            performedBy: actorId,
            performedAt: now,
            changes: {
              field: 'status',
              oldValue: projectRequest.status,
              newValue: WORKFLOW_STATUSES.REJECTED,
            },
            reason: trimmedReason,
            ipAddress: req ? req.ip : null,
            userAgent: req ? req.get('User-Agent') : null,
            metadata: { stage, role, timestamp: now.toISOString() },
          },
        },
      },
      { new: true, session: session || undefined }
    );

    if (!updated) {
      throw createConflictError('Rejection conflicted with a concurrent update.');
    }

    return {
      request: updated,
      stage,
      roleLabel: label,
      reason: trimmedReason,
    };
  });

  await notifyOnRejection({
    projectRequest: outcome.request,
    roleLabel: outcome.roleLabel,
    stage: outcome.stage,
    reason: outcome.reason,
  });

  return outcome;
}

module.exports = {
  REQUEST_TYPES,
  WORKFLOW_STATUSES,
  ROLE_CONFIG,
  STAGE_ROLES,
  getUserApprovalRoles,
  resolveEffectiveStage,
  isSelfApproval,
  getActionableRolesForRequest,
  approveProjectRequestStage,
  rejectProjectRequestStage,
  notifyOnRequestSubmitted,
};
