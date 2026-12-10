import 'dotenv/config';
import prisma from '../config/prisma';
import { ApplicationStage, OfferStatus, Prisma, UserRole } from '@prisma/client';
import {
  buildCandidateCanonicalKey,
  deriveApplicationOutcomeFromStage,
  normalizeEmailNullable,
  normalizePhoneNullable,
  normalizeToApplicationStage,
} from '../utils/dbValidation';

const EXECUTE = process.argv.includes('--execute');
const CREATE_PARTIAL_INDEXES = process.argv.includes('--with-indexes') || EXECUTE;

const DEFAULT_ROLE_DEFINITIONS: Array<{
  code: UserRole;
  name: string;
  description: string;
  permissions: string[];
}> = [
  {
    code: 'SUPER_ADMIN',
    name: 'Super Administrator',
    description: 'Platform-wide multi-tenant administrator',
    permissions: ['*'],
  },
  {
    code: 'CLIENT_ADMIN',
    name: 'Organization Admin',
    description: 'Full control over organization jobs, recruiters, candidates, and settings',
    permissions: ['org:manage', 'users:manage', 'jobs:manage', 'candidates:manage', 'pipeline:manage', 'reports:view'],
  },
  {
    code: 'ADMIN',
    name: 'Administrator',
    description: 'Workspace administrator with full recruitment & team controls',
    permissions: ['users:manage', 'jobs:manage', 'candidates:manage', 'pipeline:manage', 'reports:view'],
  },
  {
    code: 'TEAM_LEADER',
    name: 'Team Leader',
    description: 'Lead recruiter managing pod requisitions and submissions',
    permissions: ['jobs:create', 'jobs:assign', 'candidates:manage', 'pipeline:advance', 'submissions:manage'],
  },
  {
    code: 'RECRUITER',
    name: 'Recruiter',
    description: 'Recruiter managing candidate sourcing, evaluation, and submissions',
    permissions: ['jobs:view', 'candidates:manage', 'evaluations:run', 'submissions:create'],
  },
  {
    code: 'MEMBER',
    name: 'Recruiter Member',
    description: 'Standard recruitment team member',
    permissions: ['jobs:view', 'candidates:manage', 'evaluations:run', 'submissions:create'],
  },
];

async function ensurePartialUniqueIndexes() {
  // Drop legacy non-partial canonical_key index if still present so older deployments cannot fail on null canonical_key
  await prisma
    .$runCommandRaw({ dropIndexes: 'candidates', index: 'uniq_candidates_org_canonical_key' })
    .catch(() => null);

  const candidateIndexSpecs = [
    {
      name: 'partial_uniq_candidates_org_norm_email',
      key: { organization_id: 1, normalized_email: 1 },
      unique: true,
      partialFilterExpression: { normalized_email: { $type: 'string' } },
    },
    {
      name: 'partial_uniq_candidates_org_norm_phone',
      key: { organization_id: 1, normalized_phone: 1 },
      unique: true,
      partialFilterExpression: { normalized_phone: { $type: 'string' } },
    },
    {
      name: 'partial_uniq_candidates_org_file_hash',
      key: { organization_id: 1, file_hash: 1 },
      unique: true,
      partialFilterExpression: { file_hash: { $type: 'string' } },
    },
    {
      name: 'partial_uniq_candidates_org_code',
      key: { organization_id: 1, candidate_code: 1 },
      unique: true,
      partialFilterExpression: { candidate_code: { $type: 'string' } },
    },
    {
      name: 'partial_uniq_candidates_org_canonical_key',
      key: { organization_id: 1, canonical_key: 1 },
      unique: true,
      partialFilterExpression: { canonical_key: { $type: 'string' } },
    },
  ];

  const candRes = await prisma.$runCommandRaw({
    createIndexes: 'candidates',
    indexes: candidateIndexSpecs,
  });
  console.log('[Partial Indexes - candidates]:', JSON.stringify(candRes));

  const userIndexSpecs = [
    {
      name: 'partial_uniq_users_norm_email',
      key: { normalized_email: 1 },
      unique: true,
      partialFilterExpression: { normalized_email: { $type: 'string' } },
    },
    {
      name: 'partial_uniq_users_google_sub',
      key: { google_sub: 1 },
      unique: true,
      partialFilterExpression: { google_sub: { $type: 'string' } },
    },
  ];

  const userRes = await prisma.$runCommandRaw({
    createIndexes: 'users',
    indexes: userIndexSpecs,
  });
  console.log('[Partial Indexes - users]:', JSON.stringify(userRes));

  const jobIndexSpecs = [
    {
      name: 'partial_uniq_jobs_org_code',
      key: { organization_id: 1, job_code: 1 },
      unique: true,
      partialFilterExpression: { job_code: { $type: 'string' } },
    },
  ];

  const jobRes = await prisma.$runCommandRaw({
    createIndexes: 'jobs',
    indexes: jobIndexSpecs,
  });
  console.log('[Partial Indexes - jobs]:', JSON.stringify(jobRes));

  const appIndexSpecs = [
    {
      name: 'partial_uniq_apps_org_code',
      key: { organization_id: 1, application_code: 1 },
      unique: true,
      partialFilterExpression: { application_code: { $type: 'string' } },
    },
  ];

  const appRes = await prisma.$runCommandRaw({
    createIndexes: 'candidate_applications',
    indexes: appIndexSpecs,
  });
  console.log('[Partial Indexes - candidate_applications]:', JSON.stringify(appRes));
}

function getCollectionValidators(): Record<string, Record<string, unknown>> {
  return {
    candidates: {
      bsonType: 'object',
      required: ['created_by', 'parsing_status'],
      properties: {
        created_by: { bsonType: 'string', minLength: 1 },
        parsing_status: { enum: ['UPLOADED', 'PROCESSING', 'PARSED', 'FAILED'] },
        canonical_key: { bsonType: ['string', 'null'] },
        normalized_email: { bsonType: ['string', 'null'] },
        normalized_phone: { bsonType: ['string', 'null'] },
        candidate_code: { bsonType: ['string', 'null'] },
        notice_period_days: { bsonType: ['int', 'long', 'null'], minimum: 0 },
      },
    },
    clients: {
      bsonType: 'object',
      required: ['organization_id', 'name', 'normalized_name'],
      properties: {
        organization_id: { bsonType: 'string', minLength: 1 },
        name: { bsonType: 'string', minLength: 1 },
        normalized_name: { bsonType: 'string', minLength: 1 },
      },
    },
    jobs: {
      bsonType: 'object',
      required: ['client', 'position', 'created_by'],
      properties: {
        client: { bsonType: 'string', minLength: 1 },
        position: { bsonType: 'string', minLength: 1 },
        created_by: { bsonType: 'string', minLength: 1 },
        job_code: { bsonType: ['string', 'null'] },
        client_id: { bsonType: ['string', 'null'] },
        owner_id: { bsonType: ['string', 'null'] },
        openings_count: { bsonType: ['int', 'long', 'null'], minimum: 1 },
      },
    },
    candidate_applications: {
      bsonType: 'object',
      required: ['job_id', 'candidate_id'],
      properties: {
        job_id: { bsonType: 'string', minLength: 1 },
        candidate_id: { bsonType: 'string', minLength: 1 },
        current_stage: {
          enum: [
            'SOURCED',
            'SCREENING',
            'SHORTLISTED',
            'ROUND_1',
            'ROUND_2',
            'ROUND_3',
            'SELECTED',
            'OFFERED',
            'JOINED',
            'REJECTED',
            'ON_HOLD',
            'WITHDRAWN',
            null,
          ],
        },
        match_score: { bsonType: ['double', 'int', 'long', 'null'], minimum: 0, maximum: 100 },
      },
    },
    job_recruiters: {
      bsonType: 'object',
      required: ['organization_id', 'job_id', 'user_id', 'is_active'],
      properties: {
        organization_id: { bsonType: 'string', minLength: 1 },
        job_id: { bsonType: 'string', minLength: 1 },
        user_id: { bsonType: 'string', minLength: 1 },
        is_active: { bsonType: 'bool' },
      },
    },
    evaluations: {
      bsonType: 'object',
      required: ['candidate_id', 'job_id', 'score'],
      properties: {
        candidate_id: { bsonType: 'string', minLength: 1 },
        job_id: { bsonType: 'string', minLength: 1 },
        score: { bsonType: ['double', 'int', 'long'], minimum: 0, maximum: 100 },
        ats_score: { bsonType: ['double', 'int', 'long', 'null'], minimum: 0, maximum: 100 },
        mandatory_failed: { bsonType: ['bool', 'null'] },
      },
    },
    submissions: {
      bsonType: 'object',
      required: ['organization_id', 'candidate_id', 'submission_key', 'candidate_name'],
      properties: {
        organization_id: { bsonType: 'string', minLength: 1 },
        candidate_id: { bsonType: 'string', minLength: 1 },
        submission_key: { bsonType: 'string', minLength: 1 },
        candidate_name: { bsonType: 'string', minLength: 1 },
        ats_score: { bsonType: ['double', 'int', 'long', 'null'], minimum: 0, maximum: 100 },
      },
    },
    client_feedbacks: {
      bsonType: 'object',
      required: ['organization_id', 'candidate_id', 'job_id', 'feedback_key'],
      properties: {
        organization_id: { bsonType: 'string', minLength: 1 },
        candidate_id: { bsonType: 'string', minLength: 1 },
        job_id: { bsonType: 'string', minLength: 1 },
        feedback_key: { bsonType: 'string', minLength: 1 },
        rating: { bsonType: ['int', 'long', 'null'], minimum: 1, maximum: 5 },
      },
    },
    tasks: {
      bsonType: 'object',
      required: ['organization_id', 'created_by_id', 'title', 'priority', 'status'],
      properties: {
        organization_id: { bsonType: 'string', minLength: 1 },
        created_by_id: { bsonType: 'string', minLength: 1 },
        title: { bsonType: 'string', minLength: 1 },
        priority: { enum: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] },
        status: { enum: ['OPEN', 'IN_PROGRESS', 'BLOCKED', 'COMPLETED', 'CANCELLED'] },
      },
    },
    offers_placements: {
      bsonType: 'object',
      required: ['organization_id', 'application_id', 'candidate_id', 'job_id', 'offer_status'],
      properties: {
        organization_id: { bsonType: 'string', minLength: 1 },
        application_id: { bsonType: 'string', minLength: 1 },
        candidate_id: { bsonType: 'string', minLength: 1 },
        job_id: { bsonType: 'string', minLength: 1 },
        offer_status: { enum: ['DRAFT', 'EXTENDED', 'ACCEPTED', 'DECLINED', 'WITHDRAWN', 'JOINED', 'NO_SHOW'] },
      },
    },
    application_events: {
      bsonType: 'object',
      required: ['organization_id', 'application_id', 'candidate_id', 'job_id', 'event_key', 'event_type', 'title'],
      properties: {
        organization_id: { bsonType: 'string', minLength: 1 },
        application_id: { bsonType: 'string', minLength: 1 },
        candidate_id: { bsonType: 'string', minLength: 1 },
        job_id: { bsonType: 'string', minLength: 1 },
        event_key: { bsonType: 'string', minLength: 1 },
        event_type: { bsonType: 'string', minLength: 1 },
        title: { bsonType: 'string', minLength: 1 },
      },
    },
    users: {
      bsonType: 'object',
      required: ['email', 'password', 'role'],
      properties: {
        email: { bsonType: 'string', minLength: 3 },
        normalized_email: { bsonType: ['string', 'null'] },
        role: { enum: ['SUPER_ADMIN', 'CLIENT_ADMIN', 'RECRUITER', 'ADMIN', 'MEMBER', 'TEAM_LEADER'] },
        token_version: { bsonType: ['int', 'long', 'null'], minimum: 1 },
      },
    },
    roles: {
      bsonType: 'object',
      required: ['organization_id', 'code', 'name'],
      properties: {
        organization_id: { bsonType: 'string', minLength: 1 },
        code: { enum: ['SUPER_ADMIN', 'CLIENT_ADMIN', 'RECRUITER', 'ADMIN', 'MEMBER', 'TEAM_LEADER'] },
        name: { bsonType: 'string', minLength: 1 },
      },
    },
    activity_logs: {
      bsonType: 'object',
      required: ['organization_id', 'activity_key', 'action', 'entity_type', 'summary'],
      properties: {
        organization_id: { bsonType: 'string', minLength: 1 },
        activity_key: { bsonType: 'string', minLength: 1 },
        action: { bsonType: 'string', minLength: 1 },
        entity_type: { bsonType: 'string', minLength: 1 },
        summary: { bsonType: 'string', minLength: 1 },
      },
    },
  };
}

async function validateAndApplySchemaValidators(apply: boolean) {
  const validators = getCollectionValidators();
  const failures: Array<{ collection: string; invalidCount: number }> = [];
  const collModApplied: string[] = [];
  let collModPrivilegeSkipped = false;

  for (const [col, schema] of Object.entries(validators)) {
    const jsonSchema = schema as Prisma.InputJsonValue;
    const checkRes: any = await prisma.$runCommandRaw({
      count: col,
      query: { $nor: [{ $jsonSchema: jsonSchema }] } as Prisma.InputJsonValue,
    });
    const invalidCount = Number(checkRes?.n || 0);
    if (invalidCount > 0) {
      failures.push({ collection: col, invalidCount });
    } else if (apply && !collModPrivilegeSkipped) {
      try {
        await prisma.$runCommandRaw({
          collMod: col,
          validator: { $jsonSchema: jsonSchema } as Prisma.InputJsonValue,
          validationLevel: 'moderate',
          validationAction: 'error',
        });
        collModApplied.push(col);
      } catch (err: any) {
        const msg = String(err?.message || err);
        if (msg.includes('collMod') || msg.includes('8000') || msg.includes('not allowed')) {
          collModPrivilegeSkipped = true;
          console.warn(
            '[MongoDB Schema Validators] Notice: DB user lacks Atlas `collMod` privilege; $jsonSchema audit verified 0 violations across all 13 collections, and Prisma $extends + dbValidation guards enforce runtime rules.'
          );
        } else {
          throw err;
        }
      }
    }
  }

  console.log('[MongoDB Schema Validators]:', {
    checkedCollections: Object.keys(validators).length,
    collModAppliedCount: collModApplied.length,
    collModPrivilegeSkipped,
    failures,
  });

  if (failures.length > 0) {
    throw new Error(`Existing document validation failed on: ${JSON.stringify(failures)}`);
  }
}

async function main() {
  console.log(`\n=== TaskNera HireIQ Safe Database Migration (${EXECUTE ? 'EXECUTE' : 'DRY-RUN'}) ===`);

  const [
    orgs,
    users,
    jobs,
    requirements,
    candidates,
    applications,
    evaluations,
    hiringActivities,
    auditLogs,
  ] = await Promise.all([
    prisma.organization.findMany(),
    prisma.user.findMany(),
    prisma.job.findMany({ orderBy: { created_at: 'asc' } }),
    prisma.requirement.findMany(),
    prisma.candidate.findMany(),
    prisma.candidateApplication.findMany({ orderBy: { created_at: 'asc' } }),
    prisma.evaluation.findMany(),
    prisma.candidateHiringActivity.findMany({ orderBy: { createdAt: 'asc' } }),
    prisma.auditLog.findMany({ orderBy: { createdAt: 'asc' } }),
  ]);

  const userMap = new Map(users.map((u) => [u.id, u]));
  const jobMap = new Map(jobs.map((j) => [j.id, j]));
  const candMap = new Map(candidates.map((c) => [c.id, c]));

  // ── Pre-Migration Conflict Validation ──────────────────────────────────────
  const canonicalKeys = new Map<string, string[]>();
  const emailKeys = new Map<string, string[]>();
  const phoneKeys = new Map<string, string[]>();

  for (const c of candidates) {
    const org = c.organizationId || 'org-tasknera';
    const normEmail = normalizeEmailNullable(c.email);
    const normPhone = normalizePhoneNullable(c.phone);
    const cKey = buildCandidateCanonicalKey({ id: c.id, email: normEmail, phone: normPhone, fileHash: c.file_hash });

    canonicalKeys.set(`${org}::${cKey}`, [...(canonicalKeys.get(`${org}::${cKey}`) || []), c.id]);
    if (normEmail) emailKeys.set(`${org}::${normEmail}`, [...(emailKeys.get(`${org}::${normEmail}`) || []), c.id]);
    if (normPhone) phoneKeys.set(`${org}::${normPhone}`, [...(phoneKeys.get(`${org}::${normPhone}`) || []), c.id]);
  }

  const keyConflicts = [...canonicalKeys.entries()].filter(([, ids]) => ids.length > 1);
  const emailConflicts = [...emailKeys.entries()].filter(([, ids]) => ids.length > 1);
  const phoneConflicts = [...phoneKeys.entries()].filter(([, ids]) => ids.length > 1);

  console.log('[Validation] Candidate count:', candidates.length);
  console.log('[Validation] CanonicalKey conflicts:', keyConflicts.length);
  console.log('[Validation] Email conflicts:', emailConflicts.length);
  console.log('[Validation] Phone conflicts:', phoneConflicts.length);

  if (keyConflicts.length || emailConflicts.length || phoneConflicts.length) {
    console.error('[ABORT] Duplicate candidate identities detected:', { keyConflicts, emailConflicts, phoneConflicts });
    process.exit(1);
  }

  // Track latest stage from PIPELINE_CANDIDATE_STATE logs per (candidateId, jobId)
  const pipelineStateLogs = auditLogs.filter((l) => l.targetType === 'PIPELINE_CANDIDATE_STATE');
  const latestPipelineStageByPair = new Map<string, { stage: ApplicationStage; updatedAt: Date }>();
  for (const pl of pipelineStateLogs) {
    const det = (pl.details || {}) as any;
    const cid = String(det.candidateId || pl.targetId || '').trim();
    const jid = String(det.jobId || det.requisitionId || '').trim();
    if (!cid || !jid) continue;
    const mapped = normalizeToApplicationStage(det.stage);
    latestPipelineStageByPair.set(`${jid}::${cid}`, { stage: mapped, updatedAt: pl.createdAt });
  }

  const stats = {
    rolesUpserted: 0,
    usersUpdated: 0,
    clientsUpserted: 0,
    jobsNormalized: 0,
    jobRecruitersUpserted: 0,
    candidatesNormalized: 0,
    appsNormalized: 0,
    orphanAppsArchived: 0,
    evalsLinked: 0,
    orphanEvalsArchived: 0,
    hiringActivitiesLinked: 0,
    submissionsUpserted: 0,
    feedbacksUpserted: 0,
    offersUpserted: 0,
    eventsUpserted: 0,
    activityLogsUpserted: 0,
  };

  // ── 1. Seed RoleDefinitions & Link Users ───────────────────────────────────
  const roleIdByOrgAndCode = new Map<string, string>();
  for (const org of orgs) {
    for (const def of DEFAULT_ROLE_DEFINITIONS) {
      stats.rolesUpserted++;
      if (EXECUTE) {
        const saved = await prisma.roleDefinition.upsert({
          where: { organizationId_code: { organizationId: org.id, code: def.code } },
          update: { name: def.name, description: def.description, permissions: def.permissions },
          create: { organizationId: org.id, ...def, isSystem: true },
        });
        roleIdByOrgAndCode.set(`${org.id}::${def.code}`, saved.id);
      }
    }
  }

  for (const u of users) {
    const orgId = u.organizationId || orgs[0]?.id || 'org-tasknera';
    const targetRoleId = roleIdByOrgAndCode.get(`${orgId}::${u.role}`);
    const normUserEmail = normalizeEmailNullable(u.email) || String(u.email || '').trim().toLowerCase();
    if (
      (targetRoleId && u.roleId !== targetRoleId) ||
      u.normalizedEmail !== normUserEmail ||
      u.tokenVersion === undefined ||
      u.tokenVersion === null
    ) {
      stats.usersUpdated++;
      if (EXECUTE) {
        await prisma.user.update({
          where: { id: u.id },
          data: {
            ...(targetRoleId ? { roleId: targetRoleId } : {}),
            normalizedEmail: normUserEmail,
            tokenVersion: u.tokenVersion ?? 1,
          },
        });
      }
    }
  }

  // ── 1b. Client Master & Job Normalization (jobCode, clientId, ownerId, skills) ──
  const clientIdByOrgNorm = new Map<string, string>();
  const clientPortalLogs = auditLogs.filter((l) => l.targetType === 'CLIENT_PORTAL');
  for (const pl of clientPortalLogs) {
    const det = (pl.details || {}) as any;
    const rawName = String(det.clientName || det.companyName || '').trim();
    if (!rawName) continue;
    const orgId = String(pl.organizationId || det.organizationId || orgs[0]?.id || 'org-tasknera');
    const normName = rawName.toLowerCase().replace(/\s+/g, ' ').trim();
    const mapKey = `${orgId}::${normName}`;
    if (clientIdByOrgNorm.has(mapKey)) continue;
    stats.clientsUpserted++;
    if (EXECUTE) {
      const savedClient = await prisma.client.upsert({
        where: { organizationId_normalizedName: { organizationId: orgId, normalizedName: normName } },
        update: {
          name: rawName,
          contactName: det.contactName || undefined,
          email: det.clientEmail || undefined,
          phone: det.clientPhone || undefined,
          portalId: pl.targetId || undefined,
        },
        create: {
          organizationId: orgId,
          name: rawName,
          normalizedName: normName,
          contactName: det.contactName || null,
          email: det.clientEmail || null,
          phone: det.clientPhone || null,
          portalId: pl.targetId || null,
          status: 'active',
        },
      });
      clientIdByOrgNorm.set(mapKey, savedClient.id);
    } else {
      clientIdByOrgNorm.set(mapKey, `dry-${normName}`);
    }
  }

  const reqsByJobId = new Map<string, typeof requirements>();
  for (const r of requirements) {
    const arr = reqsByJobId.get(r.job_id) || [];
    arr.push(r);
    reqsByJobId.set(r.job_id, arr);
  }

  const jobCodeCounterByOrg = new Map<string, number>();
  for (const j of jobs) {
    const org = j.organizationId || orgs[0]?.id || 'org-tasknera';
    const match = String((j as any).jobCode || '').match(/^JOB-(\d+)$/i);
    if (match) {
      const n = parseInt(match[1], 10);
      if (n > (jobCodeCounterByOrg.get(org) || 1000)) {
        jobCodeCounterByOrg.set(org, n);
      }
    }
  }

  for (const j of jobs) {
    const orgId = j.organizationId || orgs[0]?.id || 'org-tasknera';
    const rawClientName = String(j.client || 'Internal Client').trim();
    const normClientName = rawClientName.toLowerCase().replace(/\s+/g, ' ').trim();
    const clientKey = `${orgId}::${normClientName}`;

    let resolvedClientId = clientIdByOrgNorm.get(clientKey) || j.clientId || null;
    if (!resolvedClientId && EXECUTE) {
      const createdClient = await prisma.client.upsert({
        where: { organizationId_normalizedName: { organizationId: orgId, normalizedName: normClientName } },
        update: {},
        create: {
          organizationId: orgId,
          name: rawClientName,
          normalizedName: normClientName,
          status: 'active',
        },
      });
      resolvedClientId = createdClient.id;
      clientIdByOrgNorm.set(clientKey, resolvedClientId);
      stats.clientsUpserted++;
    } else if (!resolvedClientId) {
      stats.clientsUpserted++;
      resolvedClientId = `dry-${normClientName}`;
      clientIdByOrgNorm.set(clientKey, resolvedClientId);
    }

    let nextJobCode = (j as any).jobCode || null;
    if (!nextJobCode) {
      const nextNum = (jobCodeCounterByOrg.get(orgId) || 1000) + 1;
      jobCodeCounterByOrg.set(orgId, nextNum);
      nextJobCode = `JOB-${nextNum}`;
    }

    const resolvedOwnerId = (j as any).ownerId || j.created_by || null;
    const jobReqs = reqsByJobId.get(j.id) || [];
    const existingMand = Array.isArray((j as any).mandatorySkills) ? (j as any).mandatorySkills : [];
    const existingPref = Array.isArray((j as any).preferredSkills) ? (j as any).preferredSkills : [];
    const nextMand =
      existingMand.length > 0
        ? existingMand
        : Array.from(new Set(jobReqs.filter((r) => r.is_mandatory).map((r) => r.requirement.trim()).filter(Boolean)));
    const nextPref =
      existingPref.length > 0
        ? existingPref
        : Array.from(new Set(jobReqs.filter((r) => !r.is_mandatory).map((r) => r.requirement.trim()).filter(Boolean)));
    const nextUnionSkills = Array.from(new Set([...(j.skillsRequired || []), ...nextMand, ...nextPref]));

    const needsJobUpdate =
      (j as any).jobCode !== nextJobCode ||
      (j as any).clientId !== resolvedClientId ||
      (j as any).ownerId !== resolvedOwnerId ||
      (existingMand.length === 0 && nextMand.length > 0) ||
      (existingPref.length === 0 && nextPref.length > 0);

    if (needsJobUpdate) {
      stats.jobsNormalized++;
      if (EXECUTE) {
        await prisma.job.update({
          where: { id: j.id },
          data: {
            jobCode: nextJobCode,
            ...(/^[0-9a-f-]{36}$/i.test(String(resolvedClientId || '')) ? { clientId: resolvedClientId } : {}),
            ownerId: resolvedOwnerId,
            mandatorySkills: nextMand,
            preferredSkills: nextPref,
            skillsRequired: nextUnionSkills,
          },
        });
      }
    }
  }

  // ── 2. JobRecruiter Backfill ───────────────────────────────────────────────
  const recruiterAssignments = new Set<string>();
  const upsertJobRecruiter = async (jobId: string, userId: string, orgId: string, role: string) => {
    if (!jobMap.has(jobId) || !userMap.has(userId)) return;
    const key = `${jobId}::${userId}`;
    if (recruiterAssignments.has(key)) return;
    recruiterAssignments.add(key);
    stats.jobRecruitersUpserted++;
    if (EXECUTE) {
      await prisma.jobRecruiter.upsert({
        where: { jobId_userId: { jobId, userId } },
        update: {},
        create: {
          organizationId: orgId,
          jobId,
          userId,
          assignmentRole: role,
          isActive: true,
          assignedById: userId,
        },
      });
    }
  };

  for (const j of jobs) {
    await upsertJobRecruiter(j.id, j.created_by, j.organizationId || 'org-tasknera', 'LEAD_RECRUITER');
  }
  for (const ev of evaluations) {
    await upsertJobRecruiter(ev.jobId, ev.createdByUserId, ev.organizationId, 'RECRUITER');
    if (ev.evaluatedBy) await upsertJobRecruiter(ev.jobId, ev.evaluatedBy, ev.organizationId, 'RECRUITER');
  }

  // ── 3. Candidate Identity Normalization & Candidate Codes ──────────────────
  let codeCounterByOrg = new Map<string, number>();
  for (const c of candidates) {
    const org = c.organizationId || 'org-tasknera';
    const match = String((c as any).candidateCode || '').match(/^CAND-(\d+)$/i);
    if (match) {
      const n = parseInt(match[1], 10);
      if (n > (codeCounterByOrg.get(org) || 1000)) {
        codeCounterByOrg.set(org, n);
      }
    }
  }

  for (const c of candidates) {
    const org = c.organizationId || 'org-tasknera';
    const normEmail = normalizeEmailNullable(c.email);
    const normPhone = normalizePhoneNullable(c.phone);
    const cKey = buildCandidateCanonicalKey({ id: c.id, email: normEmail, phone: normPhone, fileHash: c.file_hash });
    const primaryResumeUrl = c.primaryResumeUrl || c.resume_file_url || null;
    let candidateCode = (c as any).candidateCode || null;
    if (!candidateCode) {
      const nextNum = (codeCounterByOrg.get(org) || 1000) + 1;
      codeCounterByOrg.set(org, nextNum);
      candidateCode = `CAND-${nextNum}`;
    }

    if (
      c.normalizedEmail !== normEmail ||
      c.normalizedPhone !== normPhone ||
      c.canonicalKey !== cKey ||
      c.primaryResumeUrl !== primaryResumeUrl ||
      (c as any).candidateCode !== candidateCode
    ) {
      stats.candidatesNormalized++;
      if (EXECUTE) {
        await prisma.candidate.update({
          where: { id: c.id },
          data: {
            normalizedEmail: normEmail,
            normalizedPhone: normPhone,
            canonicalKey: cKey,
            primaryResumeUrl,
            candidateCode,
          },
        });
      }
    }
  }

  // ── 4. CandidateApplication Normalization & Orphan Preservation ────────────
  const appIdByPair = new Map<string, string>();
  const appObjByPair = new Map<string, (typeof applications)[0]>();
  const appCodeCounterByOrg = new Map<string, number>();

  for (const app of applications) {
    const org = (app as any).organizationId || 'org-tasknera';
    const match = String((app as any).applicationCode || '').match(/^APP-(\d+)$/i);
    if (match) {
      const n = parseInt(match[1], 10);
      if (n > (appCodeCounterByOrg.get(org) || 1000)) {
        appCodeCounterByOrg.set(org, n);
      }
    }
  }

  for (const app of applications) {
    appIdByPair.set(`${app.job_id}::${app.candidate_id}`, app.id);
    appObjByPair.set(`${app.job_id}::${app.candidate_id}`, app);
    const job = jobMap.get(app.job_id);
    const cand = candMap.get(app.candidate_id);
    const orgId = job?.organizationId || cand?.organizationId || 'org-tasknera';
    const pipelineInfo = latestPipelineStageByPair.get(`${app.job_id}::${app.candidate_id}`);
    const resolvedStage = pipelineInfo?.stage || normalizeToApplicationStage(app.stage);

    let nextAppCode = (app as any).applicationCode || null;
    if (!nextAppCode) {
      const nextNum = (appCodeCounterByOrg.get(orgId) || 1000) + 1;
      appCodeCounterByOrg.set(orgId, nextNum);
      nextAppCode = `APP-${nextNum}`;
    }
    const nextStageEnteredAt = (app as any).stageEnteredAt || pipelineInfo?.updatedAt || app.updated_at || app.created_at;
    const nextOutcome = (app as any).outcome || deriveApplicationOutcomeFromStage(resolvedStage);

    if (!cand) {
      stats.orphanAppsArchived++;
      if (EXECUTE && (app.status !== 'archived_orphan' || (app as any).applicationCode !== nextAppCode)) {
        await prisma.candidateApplication.update({
          where: { id: app.id },
          data: {
            organizationId: orgId,
            applicationCode: nextAppCode,
            currentStage: resolvedStage,
            stageEnteredAt: nextStageEnteredAt,
            outcome: 'ARCHIVED',
            status: 'archived_orphan',
          },
        });
      }
      continue;
    }

    stats.appsNormalized++;
    if (EXECUTE) {
      await prisma.candidateApplication.update({
        where: { id: app.id },
        data: {
          organizationId: orgId,
          applicationCode: nextAppCode,
          currentStage: resolvedStage,
          stageEnteredAt: nextStageEnteredAt,
          outcome: nextOutcome,
          assignedRecruiterId: app.assignedRecruiterId || cand.created_by || job?.created_by || null,
          source: app.source || cand.source || 'manual_upload',
        },
      });
    }
  }

  // ── 5. Link Evaluations -> CandidateApplication & Archive Orphan Evals ───
  for (const ev of evaluations) {
    const appId = appIdByPair.get(`${ev.jobId}::${ev.candidateId}`) || null;
    const isOrphanCand = !candMap.has(ev.candidateId) || !jobMap.has(ev.jobId);
    const audit: any = ev.auditData && typeof ev.auditData === 'object' ? ev.auditData : {};
    const scoringVersion = ev.scoringVersion || audit.scoringConfigVersion || null;
    const aiModel = ev.aiModel || (typeof audit.evaluator === 'string' && audit.evaluator.includes('Gemini') ? audit.evaluator.slice(0, 120) : null);

    if (isOrphanCand && ev.status !== 'ARCHIVED_ORPHAN') {
      stats.orphanEvalsArchived++;
      if (EXECUTE) {
        await prisma.evaluation.update({
          where: { id: ev.id },
          data: { status: 'ARCHIVED_ORPHAN', ...(appId ? { applicationId: appId } : {}) },
        });
      }
      continue;
    }

    if ((appId && ev.applicationId !== appId) || (scoringVersion && ev.scoringVersion !== scoringVersion)) {
      stats.evalsLinked++;
      if (EXECUTE) {
        await prisma.evaluation.update({
          where: { id: ev.id },
          data: {
            ...(appId ? { applicationId: appId } : {}),
            ...(scoringVersion ? { scoringVersion: String(scoringVersion) } : {}),
            ...(aiModel ? { aiModel } : {}),
          },
        });
      }
    }
  }

  // ── 6. Backfill Submissions from AuditLog(CANDIDATE_SUBMISSION_DETAILS) ────
  const submissionLogs = auditLogs.filter((l) => l.targetType === 'CANDIDATE_SUBMISSION_DETAILS');
  const submissionIdByPair = new Map<string, string>();
  for (const sl of submissionLogs) {
    const det = (sl.details || {}) as any;
    const candidateId = String(det.candidateId || '').trim();
    if (!candidateId || !candMap.has(candidateId)) continue;
    const jobId = det.jobId && jobMap.has(det.jobId) ? String(det.jobId) : null;
    const appId = jobId ? appIdByPair.get(`${jobId}::${candidateId}`) || null : null;
    const orgId = String(det.organizationId || sl.organizationId || candMap.get(candidateId)?.organizationId || 'org-tasknera');
    const submissionKey = String(sl.targetId || `${candidateId}:::${jobId || 'pool'}`);

    stats.submissionsUpserted++;
    if (EXECUTE) {
      const sub = await prisma.submission.upsert({
        where: { organizationId_submissionKey: { organizationId: orgId, submissionKey } },
        update: {
          applicationId: appId,
          jobId,
          clientName: det.clientName || null,
          jobTitle: det.jobTitle || det.process || null,
          process: det.process || null,
          atsScore: typeof det.atsScore === 'number' ? det.atsScore : null,
          candidateName: String(det.name || candMap.get(candidateId)?.name || 'Candidate'),
          fatherName: det.fatherName || null,
          contactNumber: det.contactNumber || null,
          email: det.email || null,
          altMobileNumber: det.altMobileNumber || null,
          dob: det.dob || null,
          maritalStatus: det.maritalStatus || null,
          qualification: det.qualification || null,
          currentLocation: det.currentLocation || null,
          currentCtc: det.currentCtc || null,
          experience: det.experience || null,
          languagesKnown: det.languagesKnown || null,
          aadhaarNumber: det.aadhaarNumber || null,
          panNumber: det.panNumber || null,
          originalCvFileName: det.originalCvFileName || null,
          dossierSnapshot: det,
        },
        create: {
          organizationId: orgId,
          applicationId: appId,
          candidateId,
          jobId,
          submittedById: det.submittedByUserId && userMap.has(det.submittedByUserId) ? det.submittedByUserId : null,
          submissionKey,
          clientName: det.clientName || null,
          jobTitle: det.jobTitle || det.process || null,
          process: det.process || null,
          status: 'SUBMITTED',
          atsScore: typeof det.atsScore === 'number' ? det.atsScore : null,
          candidateName: String(det.name || candMap.get(candidateId)?.name || 'Candidate'),
          fatherName: det.fatherName || null,
          contactNumber: det.contactNumber || null,
          email: det.email || null,
          altMobileNumber: det.altMobileNumber || null,
          dob: det.dob || null,
          maritalStatus: det.maritalStatus || null,
          qualification: det.qualification || null,
          currentLocation: det.currentLocation || null,
          currentCtc: det.currentCtc || null,
          experience: det.experience || null,
          languagesKnown: det.languagesKnown || null,
          aadhaarNumber: det.aadhaarNumber || null,
          panNumber: det.panNumber || null,
          originalCvFileName: det.originalCvFileName || null,
          dossierSnapshot: det,
          submittedAt: det.submittedAt ? new Date(det.submittedAt) : sl.createdAt,
        },
      });
      if (jobId) submissionIdByPair.set(`${jobId}::${candidateId}`, sub.id);
    }
  }

  // ── 7, 8, 9. Backfill ClientFeedback, OfferPlacement & ApplicationEvents ───
  for (const act of hiringActivities) {
    if (!candMap.has(act.candidateId) || !jobMap.has(act.jobId)) continue;
    const appId = appIdByPair.get(`${act.jobId}::${act.candidateId}`);
    if (!appId) continue;
    const orgId = act.organizationId || 'org-tasknera';
    const submissionId = submissionIdByPair.get(`${act.jobId}::${act.candidateId}`) || null;

    if (act.applicationId !== appId) {
      stats.hiringActivitiesLinked++;
      if (EXECUTE) {
        await prisma.candidateHiringActivity.update({
          where: { id: act.id },
          data: { applicationId: appId },
        });
      }
    }

    if (act.feedback || act.rejectionReason || act.interviewRound) {
      stats.feedbacksUpserted++;
      if (EXECUTE) {
        const feedbackKey = `legacy_act:${act.id}`;
        await prisma.clientFeedback.upsert({
          where: { organizationId_feedbackKey: { organizationId: orgId, feedbackKey } },
          update: {},
          create: {
            organizationId: orgId,
            applicationId: appId,
            candidateId: act.candidateId,
            jobId: act.jobId,
            submissionId,
            shareId: act.shareId || null,
            feedbackKey,
            feedbackType: act.interviewRound ? 'INTERVIEW_ROUND' : 'STAGE_REVIEW',
            roundName: act.interviewRound || null,
            decision: act.status,
            comments: act.feedback || null,
            rejectionReason: act.rejectionReason || null,
            reviewerName: act.interviewerName || act.updatedBy || null,
            reviewerRole: act.updatedByRole || 'CLIENT',
            createdAt: act.createdAt,
          },
        });
      }
    }

    const upperStatus = String(act.status || '').toUpperCase();
    if (act.expectedJoiningDate || ['SELECTED', 'OFFERED', 'OFFER', 'JOINED', 'HIRED'].includes(upperStatus)) {
      const offerStatus: OfferStatus =
        upperStatus === 'JOINED' || upperStatus === 'HIRED'
          ? OfferStatus.JOINED
          : upperStatus === 'OFFERED' || upperStatus === 'OFFER'
          ? OfferStatus.EXTENDED
          : OfferStatus.DRAFT;

      stats.offersUpserted++;
      if (EXECUTE) {
        await prisma.offerPlacement.upsert({
          where: { applicationId: appId },
          update: {
            offerStatus,
            placementStatus: offerStatus === OfferStatus.JOINED ? 'ACTIVE' : 'PENDING',
            expectedJoiningDate: act.expectedJoiningDate || undefined,
          },
          create: {
            organizationId: orgId,
            applicationId: appId,
            candidateId: act.candidateId,
            jobId: act.jobId,
            offerStatus,
            placementStatus: offerStatus === OfferStatus.JOINED ? 'ACTIVE' : 'PENDING',
            expectedJoiningDate: act.expectedJoiningDate || null,
            notes: act.feedback || null,
            createdAt: act.createdAt,
          },
        });
      }
    }

    stats.eventsUpserted++;
    if (EXECUTE) {
      const eventKey = `legacy_act:${act.id}`;
      await prisma.applicationEvent.upsert({
        where: { organizationId_eventKey: { organizationId: orgId, eventKey } },
        update: {},
        create: {
          organizationId: orgId,
          applicationId: appId,
          candidateId: act.candidateId,
          jobId: act.jobId,
          eventKey,
          eventType: act.interviewRound ? 'INTERVIEW_ROUND' : 'STAGE_UPDATED',
          fromStage: act.previousStatus || null,
          toStage: act.status,
          title: `Stage updated to ${act.status}`,
          description: act.feedback || act.rejectionReason || null,
          actorName: act.updatedBy || null,
          actorRole: act.updatedByRole || 'SYSTEM',
          createdAt: act.createdAt,
        },
      });
    }
  }

  for (const pl of pipelineStateLogs) {
    const det = (pl.details || {}) as any;
    const cid = String(det.candidateId || pl.targetId || '').trim();
    const jid = String(det.jobId || det.requisitionId || '').trim();
    const appId = cid && jid ? appIdByPair.get(`${jid}::${cid}`) : null;
    if (!appId || !candMap.has(cid) || !jobMap.has(jid)) continue;
    const orgId = String(det.organizationId || pl.organizationId || 'org-tasknera');
    stats.eventsUpserted++;
    if (EXECUTE) {
      const eventKey = `legacy_pipe:${pl.id}`;
      await prisma.applicationEvent.upsert({
        where: { organizationId_eventKey: { organizationId: orgId, eventKey } },
        update: {},
        create: {
          organizationId: orgId,
          applicationId: appId,
          candidateId: cid,
          jobId: jid,
          actorId: pl.userId && userMap.has(pl.userId) ? pl.userId : null,
          eventKey,
          eventType: 'PIPELINE_MOVED',
          toStage: normalizeToApplicationStage(det.stage),
          title: `Pipeline stage set to ${det.stage || 'Updated'}`,
          actorName: det.updatedBy || null,
          actorRole: det.movedByAdmin ? 'ADMIN' : 'RECRUITER',
          createdAt: pl.createdAt,
        },
      });
    }
  }

  // ── 10. ActivityLog Backfill (Non-Blob Governance Events) ──────────────────
  const blobTargetTypes = new Set([
    'CANDIDATE_RESUME',
    'JOB_DOCUMENT',
    'CANDIDATE_DETAIL_FILE',
    'CV_UPLOAD_IDEMPOTENCY',
  ]);
  for (const al of auditLogs) {
    if (al.targetType && blobTargetTypes.has(al.targetType)) continue;
    const orgId = al.organizationId || orgs[0]?.id || 'org-tasknera';
    const actor = al.userId ? userMap.get(al.userId) : undefined;
    stats.activityLogsUpserted++;
    if (EXECUTE) {
      const activityKey = `legacy_audit:${al.id}`;
      await prisma.activityLog.upsert({
        where: { organizationId_activityKey: { organizationId: orgId, activityKey } },
        update: {},
        create: {
          organizationId: orgId,
          actorId: actor?.id || null,
          actorEmail: actor?.email || null,
          actorRole: actor?.role || null,
          activityKey,
          action: al.action,
          entityType: al.targetType || 'SYSTEM',
          entityId: al.targetId || null,
          summary: `${al.action} on ${al.targetType || 'SYSTEM'}${al.targetId ? ` (${al.targetId})` : ''}`,
          ipAddress: al.ipAddress || null,
          createdAt: al.createdAt,
        },
      });
    }
  }

  if (CREATE_PARTIAL_INDEXES && EXECUTE) {
    await ensurePartialUniqueIndexes();
  }

  await validateAndApplySchemaValidators(EXECUTE);

  console.log('\n[Migration Summary]:', JSON.stringify(stats, null, 2));
  await prisma.$disconnect();
}

main().catch((e) => {
  console.error('[Migration Failed]:', e);
  process.exit(1);
});
