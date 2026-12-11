import { Response } from 'express';
import { AuthRequest } from '../middleware/authMiddleware';
import prisma from '../config/prisma';
import { buildOrgFilter, isSameOrg, isSuperAdminUser, isUuid } from '../utils/orgUtils';
import { computeRecordDiff, recordActivityLog } from '../services/activityHistoryService';
import {
  ACTIVE_RECORD_FILTER,
  CanonicalRoleTier,
  DEFAULT_ROLE_PERMISSIONS,
  MODULE_PERMISSIONS,
  buildCandidateScopeWhere,
  getPermissionsForUser,
  invalidateRolePermissionCache,
  mapRoleTierToUserRole,
  maskEmailAddress,
  maskPhoneNumber,
  resolveAccessScope,
  resolveCanonicalRoleTier,
  userHasPermission,
} from '../services/rbacService';

const NON_ACTIVITY_AUDIT_BLOBS = new Set([
  'CANDIDATE_RESUME',
  'JOB_DOCUMENT',
  'CANDIDATE_DETAIL_FILE',
  'CLIENT_PORTAL',
]);

/**
 * GET /api/audit/my-permissions & /api/users/me/permissions
 * Returns the caller's resolved role tier, team visibility scope, and effective module permissions.
 */
export const getMyPermissionsController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const [perms, scope] = await Promise.all([
      getPermissionsForUser(req.user),
      resolveAccessScope(req.user),
    ]);

    res.status(200).json({
      success: true,
      userId: req.user.userId,
      email: req.user.email,
      rawRole: req.user.role,
      roleTier: scope.tier,
      team: req.user.team || 'General',
      assignedTeams: req.user.assignedTeams || [],
      monitoredTeams: scope.monitoredTeams,
      permissions: Array.from(perms),
      isAdmin: scope.isAdmin,
      isManager: scope.isManager,
      isTeamLead: scope.isTeamLead,
      isRecruiter: scope.isRecruiter,
    });
  } catch (err: any) {
    console.error('[My Permissions Error]:', err);
    res.status(500).json({ error: 'Failed to resolve permissions' });
  }
};

/**
 * GET /api/audit/roles & /api/users/roles
 * Lists the 4 HireIQ roles (ADMIN, MANAGER, TEAM_LEAD, RECRUITER) and all module permissions.
 */
export const listRoleDefinitionsController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const orgId = req.user.organizationId || 'org-tasknera';
    const customDefs = await prisma.roleDefinition
      .findMany({
        where: { organizationId: buildOrgFilter(orgId) },
      })
      .catch(() => []);

    const tiers: CanonicalRoleTier[] = ['ADMIN', 'MANAGER', 'TEAM_LEAD', 'RECRUITER'];
    const roles = tiers.map((tier) => {
      const code = mapRoleTierToUserRole(tier);
      const custom = customDefs.find((d) => d.code === code);
      return {
        tier,
        code,
        name:
          custom?.name ||
          (tier === 'ADMIN'
            ? 'Admin'
            : tier === 'MANAGER'
            ? 'Manager'
            : tier === 'TEAM_LEAD'
            ? 'Team Lead'
            : 'Recruiter'),
        description:
          custom?.description ||
          (tier === 'ADMIN'
            ? 'Full organization-wide administrative access across all modules, permissions, and deleted record recovery.'
            : tier === 'MANAGER'
            ? 'Monitors assigned teams, approves final stages/offers, views team PII/audit logs, and exports MIS.'
            : tier === 'TEAM_LEAD'
            ? 'Manages assigned team candidates/jobs/tasks and shortlist approvals without delete or MIS export access.'
            : 'Accesses only permitted records with restricted sensitive candidate PII, no delete, no export, and no protected stage moves.'),
        permissions:
          tier === 'ADMIN'
            ? [...MODULE_PERMISSIONS]
            : custom && custom.permissions.length > 0
            ? custom.permissions
            : DEFAULT_ROLE_PERMISSIONS[tier],
      };
    });

    res.status(200).json({
      success: true,
      roles,
      allPermissions: [...MODULE_PERMISSIONS],
    });
  } catch (err: any) {
    console.error('[List Roles Error]:', err);
    res.status(500).json({ error: 'Failed to load role definitions' });
  }
};

/**
 * PUT /api/audit/roles/:roleCode & /api/users/roles/:roleCode
 * Updates module permissions for a role (Admin only) and records previousValue -> newValue audit diff.
 */
export const updateRoleDefinitionController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const rawCode = String(req.params.roleCode || '').toUpperCase().trim();
    const tier: CanonicalRoleTier = resolveCanonicalRoleTier(rawCode);
    if (tier === 'ADMIN') {
      res.status(400).json({ error: 'Admin role retains system-wide permissions and cannot be restricted.' });
      return;
    }

    const dbCode = mapRoleTierToUserRole(tier);
    const orgId = req.user.organizationId || 'org-tasknera';
    const validPermSet = new Set<string>(MODULE_PERMISSIONS);
    const incomingPerms = Array.isArray(req.body?.permissions)
      ? Array.from(new Set(req.body.permissions.map((p: unknown) => String(p || '').trim()).filter((p: string) => validPermSet.has(p))))
      : [];

    const existing = await prisma.roleDefinition
      .findFirst({
        where: { organizationId: buildOrgFilter(orgId), code: dbCode },
      })
      .catch(() => null);

    const prevPerms = existing?.permissions?.length ? existing.permissions : DEFAULT_ROLE_PERMISSIONS[tier];

    const saved = existing
      ? await prisma.roleDefinition.update({
          where: { id: existing.id },
          data: {
            permissions: incomingPerms as string[],
            ...(req.body?.description !== undefined ? { description: String(req.body.description || '') } : {}),
          },
        })
      : await prisma.roleDefinition.create({
          data: {
            organizationId: orgId,
            code: dbCode,
            name: tier === 'MANAGER' ? 'Manager' : tier === 'TEAM_LEAD' ? 'Team Lead' : 'Recruiter',
            permissions: incomingPerms as string[],
            isSystem: true,
          },
        });

    invalidateRolePermissionCache(orgId);

    const diff = computeRecordDiff({ permissions: prevPerms }, { permissions: saved.permissions });
    await recordActivityLog({
      organizationId: orgId,
      actorId: req.user.userId,
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'ROLE_PERMISSIONS_UPDATED',
      entityType: 'RoleDefinition',
      entityId: saved.id,
      summary: `Updated permissions for ${tier} role`,
      previousValue: diff.previousValue || { permissions: prevPerms },
      newValue: diff.newValue || { permissions: saved.permissions },
    });

    res.status(200).json({ success: true, role: saved });
  } catch (err: any) {
    console.error('[Update Role Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to update role permissions' });
  }
};

/**
 * GET /api/audit/logs
 * Returns unified structured Audit & Activity logs recording:
 * User ID, Action performed, Record affected, Previous value, New value, Timestamp.
 */
export const getUnifiedAuditLogsController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const scope = await resolveAccessScope(req.user);
    const orgId = scope.organizationId;
    const limit = Math.min(Math.max(parseInt(String(req.query.limit || '200'), 10) || 200, 1), 500);
    const actionFilter = req.query.action && String(req.query.action) !== 'ALL' ? String(req.query.action).trim() : null;
    const entityFilter = req.query.entityType && String(req.query.entityType) !== 'ALL' ? String(req.query.entityType).trim() : null;
    const userIdFilter = req.query.userId && String(req.query.userId) !== 'ALL' ? String(req.query.userId).trim() : null;
    const search = String(req.query.search || '').trim().toLowerCase();

    const actWhere: any = {};
    if (!isSuperAdminUser(req.user)) {
      actWhere.organizationId = buildOrgFilter(orgId);
      if (scope.isManager && scope.teamUserIds.size > 0) {
        actWhere.actorId = { in: Array.from(scope.teamUserIds) };
      }
    }
    if (actionFilter) actWhere.action = actionFilter;
    if (entityFilter) actWhere.entityType = { equals: entityFilter, mode: 'insensitive' };
    if (userIdFilter) actWhere.actorId = userIdFilter;

    const [activityRows, legacyAuditRows] = await Promise.all([
      prisma.activityLog
        .findMany({
          where: actWhere,
          include: {
            actor: { select: { id: true, name: true, email: true, role: true, team: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: limit,
        })
        .catch(() => []),
      scope.isAdmin
        ? prisma.auditLog
            .findMany({
              where: {
                ...(isSuperAdminUser(req.user) ? {} : { organizationId: buildOrgFilter(orgId) }),
                targetType: { notIn: Array.from(NON_ACTIVITY_AUDIT_BLOBS) },
              },
              include: {
                user: { select: { id: true, name: true, email: true, role: true } },
              },
              orderBy: { createdAt: 'desc' },
              take: Math.min(100, limit),
            })
            .catch(() => [])
        : Promise.resolve([]),
    ]);

    const unified = [
      ...activityRows.map((a) => ({
        id: a.id,
        source: 'ACTIVITY_LOG',
        userId: a.actorId || null,
        userName: a.actor?.name || a.actorEmail || 'System',
        userEmail: a.actor?.email || a.actorEmail || null,
        userRole: a.actor?.role || a.actorRole || null,
        action: a.action,
        targetType: a.entityType,
        targetId: a.entityId || null,
        recordAffected: `${a.entityType}${a.entityId ? `:${a.entityId}` : ''}`,
        summary: a.summary,
        previousValue: (a as any).previousValue ?? null,
        newValue: (a as any).newValue ?? (a.changes ?? null),
        changes: a.changes ?? null,
        timestamp: a.createdAt.toISOString(),
        createdAt: a.createdAt.toISOString(),
        user: a.actor ? { id: a.actor.id, name: a.actor.name, email: a.actor.email } : { name: a.actorEmail, email: a.actorEmail },
        details: {
          summary: a.summary,
          previousValue: (a as any).previousValue ?? null,
          newValue: (a as any).newValue ?? (a.changes ?? null),
        },
      })),
      ...legacyAuditRows.map((l: any) => ({
        id: l.id,
        source: 'AUDIT_LOG',
        userId: l.userId || null,
        userName: l.user?.name || l.user?.email || 'System',
        userEmail: l.user?.email || null,
        userRole: l.user?.role || null,
        action: l.action,
        targetType: l.targetType || 'System',
        targetId: l.targetId || null,
        recordAffected: `${l.targetType || 'System'}${l.targetId ? `:${l.targetId}` : ''}`,
        summary: l.details?.summary || `${l.action} on ${l.targetType || 'record'}`,
        previousValue: l.details?.previousValue ?? null,
        newValue: l.details?.newValue ?? (l.details ?? null),
        changes: l.details ?? null,
        timestamp: l.createdAt.toISOString(),
        createdAt: l.createdAt.toISOString(),
        user: l.user || null,
        details: l.details || null,
      })),
    ]
      .filter((row) => {
        if (actionFilter && row.action !== actionFilter) return false;
        if (entityFilter && String(row.targetType || '').toLowerCase() !== entityFilter.toLowerCase()) return false;
        if (userIdFilter && row.userId !== userIdFilter) return false;
        if (search) {
          const hay = [
            row.userId,
            row.userName,
            row.userEmail,
            row.action,
            row.targetType,
            row.targetId,
            row.summary,
            JSON.stringify(row.previousValue || ''),
            JSON.stringify(row.newValue || ''),
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          return hay.includes(search);
        }
        return true;
      })
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, limit);

    res.status(200).json({
      success: true,
      count: unified.length,
      logs: unified,
    });
  } catch (err: any) {
    console.error('[Unified Audit Logs Error]:', err);
    res.status(500).json({ error: 'Failed to load audit logs' });
  }
};

/**
 * GET /api/audit/deleted
 * Lists soft-deleted records across important entities (Admin only).
 */
export const listSoftDeletedRecordsController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const orgId = req.user.organizationId || 'org-tasknera';
    const superAdmin = isSuperAdminUser(req.user);
    const baseWhere: any = {
      ...(superAdmin ? {} : { organizationId: buildOrgFilter(orgId) }),
      deletedAt: { not: null },
    };

    const [candidates, jobs, clients, applications, tasks, offers] = await Promise.all([
      prisma.candidate
        .findMany({
          where: baseWhere,
          select: { id: true, candidateCode: true, name: true, email: true, deletedAt: true, deletedById: true, deleteReason: true },
          orderBy: { deletedAt: 'desc' },
          take: 100,
        })
        .catch(() => []),
      prisma.job
        .findMany({
          where: baseWhere,
          select: { id: true, jobCode: true, position: true, client: true, deletedAt: true, deletedById: true, deleteReason: true },
          orderBy: { deletedAt: 'desc' },
          take: 100,
        })
        .catch(() => []),
      prisma.client
        .findMany({
          where: baseWhere,
          select: { id: true, clientCode: true, name: true, deletedAt: true, deletedById: true, deleteReason: true },
          orderBy: { deletedAt: 'desc' },
          take: 100,
        })
        .catch(() => []),
      prisma.candidateApplication
        .findMany({
          where: baseWhere,
          select: { id: true, applicationCode: true, currentStage: true, deletedAt: true, deletedById: true, deleteReason: true },
          orderBy: { deletedAt: 'desc' },
          take: 100,
        })
        .catch(() => []),
      prisma.task
        .findMany({
          where: baseWhere,
          select: { id: true, taskCode: true, title: true, deletedAt: true, deletedById: true, deleteReason: true },
          orderBy: { deletedAt: 'desc' },
          take: 100,
        })
        .catch(() => []),
      prisma.offerPlacement
        .findMany({
          where: baseWhere,
          select: { id: true, placementCode: true, offerStatus: true, deletedAt: true, deletedById: true, deleteReason: true },
          orderBy: { deletedAt: 'desc' },
          take: 100,
        })
        .catch(() => []),
    ]);

    const deletedItems = [
      ...candidates.map((c) => ({
        entityType: 'Candidate',
        id: c.id,
        code: c.candidateCode,
        label: c.name || c.email || c.id,
        deletedAt: c.deletedAt,
        deletedById: c.deletedById,
        deleteReason: c.deleteReason,
      })),
      ...jobs.map((j) => ({
        entityType: 'Job',
        id: j.id,
        code: j.jobCode,
        label: `${j.position} (${j.client})`,
        deletedAt: j.deletedAt,
        deletedById: j.deletedById,
        deleteReason: j.deleteReason,
      })),
      ...clients.map((cl) => ({
        entityType: 'Client',
        id: cl.id,
        code: cl.clientCode,
        label: cl.name,
        deletedAt: cl.deletedAt,
        deletedById: cl.deletedById,
        deleteReason: cl.deleteReason,
      })),
      ...applications.map((a) => ({
        entityType: 'CandidateApplication',
        id: a.id,
        code: a.applicationCode,
        label: `Application ${a.applicationCode || a.id} (${a.currentStage})`,
        deletedAt: a.deletedAt,
        deletedById: a.deletedById,
        deleteReason: a.deleteReason,
      })),
      ...tasks.map((t) => ({
        entityType: 'Task',
        id: t.id,
        code: t.taskCode,
        label: t.title,
        deletedAt: t.deletedAt,
        deletedById: t.deletedById,
        deleteReason: t.deleteReason,
      })),
      ...offers.map((o) => ({
        entityType: 'OfferPlacement',
        id: o.id,
        code: o.placementCode,
        label: `Offer ${o.placementCode || o.id} (${o.offerStatus})`,
        deletedAt: o.deletedAt,
        deletedById: o.deletedById,
        deleteReason: o.deleteReason,
      })),
    ].sort((a, b) => new Date(b.deletedAt || 0).getTime() - new Date(a.deletedAt || 0).getTime());

    res.status(200).json({ success: true, count: deletedItems.length, items: deletedItems });
  } catch (err: any) {
    console.error('[List Soft Deleted Error]:', err);
    res.status(500).json({ error: 'Failed to load soft-deleted records' });
  }
};

/**
 * POST /api/audit/restore
 * Restores a soft-deleted record (Admin only) and records previousValue -> newValue in audit logs.
 */
export const restoreSoftDeletedRecordController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const entityType = String(req.body?.entityType || '').trim();
    const id = String(req.body?.id || '').trim();
    if (!entityType || !isUuid(id)) {
      res.status(400).json({ error: 'Valid entityType and UUID id are required.' });
      return;
    }

    const orgId = req.user.organizationId || 'org-tasknera';
    const superAdmin = isSuperAdminUser(req.user);

    const modelMap: Record<string, any> = {
      Candidate: prisma.candidate,
      Job: prisma.job,
      Client: prisma.client,
      CandidateApplication: prisma.candidateApplication,
      Task: prisma.task,
      OfferPlacement: prisma.offerPlacement,
    };

    const delegate = modelMap[entityType];
    if (!delegate) {
      res.status(400).json({ error: `Unsupported entityType for restore: ${entityType}` });
      return;
    }

    const existing = await delegate.findUnique({ where: { id } }).catch(() => null);
    if (!existing) {
      res.status(404).json({ error: `${entityType} not found.` });
      return;
    }
    if (!superAdmin && !isSameOrg(existing.organizationId, orgId)) {
      res.status(403).json({ error: 'Forbidden: Record belongs to another organization.' });
      return;
    }

    const restoreData: Record<string, any> = {
      deletedAt: null,
      deletedById: null,
      deleteReason: null,
    };
    if (entityType === 'Job' && existing.status === 'deleted') restoreData.status = 'active';
    if (entityType === 'Client' && existing.status === 'deleted') restoreData.status = 'active';
    if (entityType === 'CandidateApplication' && existing.status === 'deleted') restoreData.status = 'active';

    await delegate.update({ where: { id }, data: restoreData });

    await recordActivityLog({
      organizationId: existing.organizationId || orgId,
      actorId: req.user.userId,
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'RECORD_RESTORED',
      entityType,
      entityId: id,
      summary: `Restored soft-deleted ${entityType} (${id})`,
      previousValue: { deletedAt: existing.deletedAt, deletedById: existing.deletedById, status: existing.status ?? null },
      newValue: { deletedAt: null, deletedById: null, status: restoreData.status ?? existing.status ?? null },
    });

    res.status(200).json({ success: true, message: `${entityType} restored successfully.` });
  } catch (err: any) {
    console.error('[Restore Record Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to restore record' });
  }
};

/**
 * GET /api/candidates/export
 * RBAC-protected CSV export of organization candidates (respects team & PII permissions).
 */
export const exportCandidatesCsvController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const [scope, canViewPii] = await Promise.all([
      resolveAccessScope(req.user),
      userHasPermission(req.user, 'CANDIDATES.VIEW_SENSITIVE_PII'),
    ]);
    const orgId = scope.organizationId;
    const where: any = {
      ...(isSuperAdminUser(req.user) ? {} : { organizationId: buildOrgFilter(orgId) }),
      AND: [ACTIVE_RECORD_FILTER],
    };

    const scopeWhere = buildCandidateScopeWhere(scope);
    if (scopeWhere) {
      where.AND = [scopeWhere];
    }

    const candidates = await prisma.candidate.findMany({
      where,
      select: {
        id: true,
        candidateCode: true,
        name: true,
        email: true,
        phone: true,
        location: true,
        current_title: true,
        total_experience: true,
        currentCtc: true,
        expectedCtc: true,
        noticePeriod: true,
        source: true,
        created_at: true,
      },
      orderBy: { created_at: 'desc' },
      take: 2000,
    });

    const csvCell = (val: unknown) => {
      const s = val === null || val === undefined ? '' : String(val);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };

    const lines = [
      ['Candidate Code', 'Name', 'Email', 'Phone', 'Location', 'Title', 'Experience', 'Current CTC', 'Expected CTC', 'Notice Period', 'Source', 'Created At'].map(csvCell).join(','),
      ...candidates.map((c) =>
        [
          c.candidateCode || c.id,
          c.name,
          canViewPii ? c.email : maskEmailAddress(c.email),
          canViewPii ? c.phone : maskPhoneNumber(c.phone),
          c.location,
          c.current_title,
          c.total_experience,
          canViewPii ? c.currentCtc : c.currentCtc ? 'Restricted (RBAC)' : '',
          canViewPii ? c.expectedCtc : c.expectedCtc ? 'Restricted (RBAC)' : '',
          c.noticePeriod,
          c.source,
          c.created_at.toISOString(),
        ]
          .map(csvCell)
          .join(',')
      ),
    ];

    await recordActivityLog({
      organizationId: orgId,
      actorId: req.user.userId,
      actorEmail: req.user.email,
      actorRole: req.user.role,
      action: 'CANDIDATES_EXPORTED',
      entityType: 'Candidate',
      summary: `Exported ${candidates.length} candidate record(s) to CSV`,
      newValue: { exportedCount: candidates.length },
    });

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="HireIQ_Candidates_${new Date().toISOString().slice(0, 10)}.csv"`);
    res.status(200).send(lines.join('\r\n'));
  } catch (err: any) {
    console.error('[Export Candidates CSV Error]:', err);
    res.status(500).json({ error: 'Failed to export candidates' });
  }
};

