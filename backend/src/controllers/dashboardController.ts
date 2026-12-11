import { Response } from 'express';
import prisma from '../config/prisma';
import { AuthRequest } from '../middleware/authMiddleware';
import { CANDIDATE_STORE } from './candidateController';
import {
  AnalyticsFilterInput,
  buildHireIqAnalytics,
  generateMisCsvExport,
} from '../services/dashboardReportsService';
import { recordActivityLog } from '../services/activityHistoryService';
import { ACTIVE_RECORD_FILTER, resolveAccessScope } from '../services/rbacService';

/**
 * Optimized Dashboard Summary Controller
 * Performs lightweight aggregate queries in parallel to return:
 * - Executive KPIs (active jobs, total candidates, evaluations, compliance)
 * - Formatted user jobs with applicant counts and top scores
 * - Recent candidate evaluations
 * 
 * Avoids any N+1 sequential fetches or heavy document processing.
 */
export const getDashboardSummaryController = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    if (!req.user || !req.user.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const currentUserId = req.user.userId;
    const callerRole = req.user.role || 'MEMBER';
    const isSuperAdmin = callerRole === 'SUPER_ADMIN';
    const isClientAdmin = callerRole === 'CLIENT_ADMIN' || callerRole === 'ADMIN';
    const userOrgId = req.user.organizationId || 'org-tasknera';
    const internalOrgSet = new Set(['org-tasknera', '2935c7d6-af40-4215-bc36-87aa454aca1c']);
    const orgFilter = internalOrgSet.has(userOrgId) ? { in: Array.from(internalOrgSet) } : userOrgId;
    const sameOrg = (a?: string | null) => {
      const ca = String(a || 'org-tasknera').trim();
      if (ca === userOrgId) return true;
      return internalOrgSet.has(ca) && internalOrgSet.has(userOrgId);
    };

    const scope = await resolveAccessScope(req.user);
    const isManagerOrAdmin = scope.isAdmin || scope.isManager || scope.isTeamLead;
    const teamUserArr = Array.from(scope.teamUserIds);

    // 1. Build Scoped Where Clauses
    const jobWhere: any = { AND: [ACTIVE_RECORD_FILTER] };
    if (!isSuperAdmin) {
      jobWhere.organizationId = orgFilter;
      if (!scope.isAdmin) {
        jobWhere.AND = [
          ...jobWhere.AND,
          scope.isRecruiter
            ? {
                OR: [
                  { created_by: currentUserId },
                  { ownerId: currentUserId },
                  { recruiters: { some: { userId: currentUserId, isActive: true } } },
                ],
              }
            : {
                OR: [
                  { created_by: { in: teamUserArr } },
                  { ownerId: { in: teamUserArr } },
                  { recruiters: { some: { userId: { in: teamUserArr }, isActive: true } } },
                  { user: { role: { in: ['SUPER_ADMIN', 'CLIENT_ADMIN', 'ADMIN'] } } },
                ],
              },
        ];
      }
    } else if (req.query.organizationId) {
      const qOrg = String(req.query.organizationId);
      jobWhere.organizationId = internalOrgSet.has(qOrg) ? { in: Array.from(internalOrgSet) } : qOrg;
    }

    const evalWhere: any = {};
    if (!isSuperAdmin) {
      evalWhere.organizationId = orgFilter;
      if (!scope.isAdmin) {
        evalWhere.AND = [
          scope.isRecruiter
            ? {
                OR: [
                  { evaluatedBy: currentUserId },
                  { createdByUserId: currentUserId },
                  { candidate: { created_by: currentUserId } },
                  { job: { created_by: currentUserId } },
                ],
              }
            : {
                OR: [
                  { evaluatedBy: { in: teamUserArr } },
                  { createdByUserId: { in: teamUserArr } },
                  { candidate: { created_by: { in: teamUserArr } } },
                  { job: { created_by: { in: teamUserArr } } },
                ],
              },
        ];
      }
    }

    const candidateWhere: any = { AND: [ACTIVE_RECORD_FILTER] };
    if (!isSuperAdmin) {
      candidateWhere.organizationId = orgFilter;
      if (!scope.isAdmin) {
        candidateWhere.created_by = scope.isRecruiter ? currentUserId : { in: teamUserArr };
      }
    }

    const activityWhere: any = {};
    if (!isSuperAdmin) {
      activityWhere.organizationId = orgFilter;
      if (!isManagerOrAdmin) {
        activityWhere.candidate = { created_by: currentUserId };
      }
    } else if (req.query.organizationId) {
      activityWhere.organizationId = String(req.query.organizationId);
    }

    // 2. Execute parallel lightweight queries
    const [jobsData, evalsData, candidateCount, candidatesList, applicationsData, activitiesData] = await Promise.all([
      // Jobs query (selected fields only; top scores derived from applicationsData below)
      prisma.job.findMany({
        where: jobWhere,
        orderBy: { created_at: 'desc' },
        take: 100,
        select: {
          id: true,
          position: true,
          client: true,
          location: true,
          work_mode: true,
          status: true,
          created_at: true,
          _count: {
            select: {
              candidates: true,
              applications: true
            }
          },
          evaluations: {
            select: {
              score: true,
              atsScore: true
            },
            take: 10,
            orderBy: { createdAt: 'desc' }
          }
        }
      }),

      // Evaluations query (scalar IDs only so orphaned candidate/job pointers never crash MongoDB Prisma joins)
      prisma.evaluation.findMany({
        where: evalWhere,
        orderBy: { createdAt: 'desc' },
        take: 40,
        select: {
          id: true,
          candidateId: true,
          jobId: true,
          score: true,
          atsScore: true,
          decision: true,
          createdAt: true,
        }
      }),

      // Total Candidate Count
      prisma.candidate.count({
        where: candidateWhere
      }),

      // Pipeline funnel seeds remaining DB candidates directly via candidateCount
      Promise.resolve([] as Array<{ id: string }>),

      // Applications with stages (indexed org filter avoids nested MongoDB relation scan)
      prisma.candidateApplication.findMany({
        where: {
          ...(!isSuperAdmin ? { organizationId: orgFilter } : {}),
          AND: [
            ACTIVE_RECORD_FILTER,
            ...(scope.isRecruiter ? [{ assignedRecruiterId: currentUserId }] : []),
          ],
        },
        take: 1500,
        orderBy: { updated_at: 'desc' },
        select: {
          id: true,
          job_id: true,
          candidate_id: true,
          stage: true,
          currentStage: true,
          currentRound: true,
          status: true,
          match_score: true
        }
      }),

      // Hiring activities for client portal events (bounded)
      prisma.candidateHiringActivity.findMany({
        where: activityWhere,
        take: 1500,
        select: {
          id: true,
          candidateId: true,
          status: true,
          interviewRound: true,
          createdAt: true
        },
        orderBy: { createdAt: 'desc' }
      })
    ]);

    const evalCandIds = Array.from(new Set(evalsData.map((e) => e.candidateId).filter(Boolean)));
    const evalJobIds = Array.from(new Set(evalsData.map((e) => e.jobId).filter(Boolean) as string[]));
    const [evalCandRows, evalJobRows] = await Promise.all([
      evalCandIds.length > 0
        ? prisma.candidate
            .findMany({
              where: { id: { in: evalCandIds }, AND: [ACTIVE_RECORD_FILTER] },
              select: { id: true, name: true, current_title: true },
            })
            .catch(() => [])
        : Promise.resolve([]),
      evalJobIds.length > 0
        ? prisma.job
            .findMany({
              where: { id: { in: evalJobIds }, AND: [ACTIVE_RECORD_FILTER] },
              select: { id: true, position: true, client: true },
            })
            .catch(() => [])
        : Promise.resolve([]),
    ]);
    const evalCandMap = new Map(evalCandRows.map((c) => [c.id, c]));
    const evalJobMap = new Map(evalJobRows.map((j) => [j.id, j]));

    const appScoresByJob = new Map<string, number[]>();
    for (const a of (applicationsData || [])) {
      if (a.job_id && typeof a.match_score === 'number' && !isNaN(a.match_score)) {
        const list = appScoresByJob.get(a.job_id);
        if (list) list.push(a.match_score);
        else appScoresByJob.set(a.job_id, [a.match_score]);
      }
    }

    // 3. Process jobs
    const formattedJobs = jobsData.map((j: any) => {
      const rawStatus = (j.status || 'Active').toLowerCase();
      const normalizedStatus = rawStatus === 'draft' ? 'Draft' : rawStatus === 'closed' ? 'Closed' : 'Active';
      const rawMode = (j.work_mode || 'Remote').trim();
      const normalizedMode = rawMode.charAt(0).toUpperCase() + rawMode.slice(1).toLowerCase();

      // Top Score calculation from stored applications and evaluations
      const appScores = appScoresByJob.get(j.id) || [];
      const evalScores = (j.evaluations || []).map((e: any) => e.atsScore ?? e.score).filter((s: any) => typeof s === 'number' && !isNaN(s));
      const allScores = [...appScores, ...evalScores];
      const topScore = allScores.length > 0 ? Math.round(Math.max(...allScores)) : null;

      const memCount = CANDIDATE_STORE.get(j.id)?.length || 0;
      const dbCount = Math.max(j._count?.candidates || 0, j._count?.applications || 0);
      const candidatesCount = Math.max(dbCount, memCount);

      return {
        id: j.id,
        title: j.position || j.title || 'Untitled Position',
        client: j.client || j.company || 'Direct Client',
        location: j.location || 'Remote',
        mode: ['Remote', 'Hybrid', 'Onsite'].includes(normalizedMode) ? normalizedMode : 'Remote',
        candidates: candidatesCount,
        topScore,
        status: normalizedStatus,
        created: j.created_at ? new Date(j.created_at).toLocaleDateString() : 'Recent'
      };
    });

    // 4. Process recent evaluations with per-(candidate, job) deduplication
    const dedupedEvalsMap = new Map<string, any>();
    for (const e of evalsData) {
      const rawScore = e.atsScore ?? e.score;
      const score = typeof rawScore === 'number' && !isNaN(rawScore) ? Math.round(rawScore) : 0;
      const decUpper = String(e.decision || '').toUpperCase().trim();
      const decisionLabel =
        decUpper === 'SUBMIT' || decUpper === 'ACCEPT'
          ? 'SUBMIT'
          : decUpper === 'REJECT' || decUpper === 'REJECTED' || decUpper === 'DO NOT SUBMIT'
          ? 'DO NOT SUBMIT'
          : 'REVIEW';
      const candId = e.candidateId || e.id;
      const candRow = evalCandMap.get(candId);
      const jobRow = e.jobId ? evalJobMap.get(e.jobId) : undefined;
      if (!candRow) continue;
      const candName = (candRow.name || 'Candidate').trim();
      const key = `${candId}:::${e.jobId || ''}`;

      const evalItem = {
        id: candId,
        name: candName,
        role: candRow.current_title || jobRow?.position || 'Applicant',
        match: score,
        decision: decisionLabel,
        time: e.createdAt ? new Date(e.createdAt).toLocaleDateString() : 'Recently',
        jobId: e.jobId
      };

      if (!dedupedEvalsMap.has(key) || dedupedEvalsMap.get(key).match < score) {
        dedupedEvalsMap.set(key, evalItem);
      }
    }

    const recentEvaluations = Array.from(dedupedEvalsMap.values());

    // 5. Update topScore on formattedJobs if evaluations had higher scores
    for (const j of formattedJobs) {
      const jEvals = recentEvaluations.filter(ev => ev.jobId === j.id);
      if (jEvals.length > 0) {
        const maxScore = Math.max(...jEvals.map(ev => ev.match));
        if (j.topScore === null || maxScore > j.topScore) {
          j.topScore = maxScore;
        }
      }
    }

    // 6. Compute aggregate stats
    const activeJobsCount = formattedJobs.filter(j => j.status === 'Active').length;
    const totalJobApplicants = formattedJobs.reduce((acc, j) => acc + (j.candidates || 0), 0);
    const totalEvaluated = Math.max(recentEvaluations.length, totalJobApplicants);
    const submitCount = recentEvaluations.filter(e => e.decision === 'SUBMIT' || e.match >= 65).length;
    const rejectCount = recentEvaluations.filter(e => e.decision === 'DO NOT SUBMIT' && e.match < 50).length;

    let avgCompliance: number | null = null;
    if (recentEvaluations.length > 0) {
      const sum = recentEvaluations.reduce((acc, curr) => acc + curr.match, 0);
      avgCompliance = Math.round((sum / recentEvaluations.length) * 10) / 10;
    }

    // 7. Calculate authoritative Pipeline Funnel stages matching Client Job Pipeline
    const FUNNEL_STAGES = [
      'Screened',
      'Shortlisted',
      'Round 1',
      'Round 2',
      'Round 3',
      'Selected',
      'Joined'
    ] as const;

    const STAGE_RANK: Record<string, number> = {
      'Screened': 1,
      'Shortlisted': 2,
      'Round 1': 3,
      'Round 2': 4,
      'Round 3': 5,
      'Selected': 6,
      'Joined': 7,
    };

    const candStageMap = new Map<string, string>();
    const updateStage = (cId: string, stage: string) => {
      if (!cId || !stage || !STAGE_RANK[stage]) return;
      const current = candStageMap.get(cId);
      if (!current || STAGE_RANK[stage] > (STAGE_RANK[current] || 0)) {
        candStageMap.set(cId, stage);
      }
    };

    // Candidates in DB start in Screened
    for (const c of (candidatesList || [])) {
      if (c && c.id) {
        candStageMap.set(c.id, 'Screened');
      }
    }

    // In-memory candidate store candidates (scoped to caller's organization)
    for (const [, memCands] of CANDIDATE_STORE.entries()) {
      for (const mc of memCands) {
        if (mc && mc.id && (isSuperAdmin || sameOrg(mc.organizationId))) {
          candStageMap.set(String(mc.id), 'Screened');
        }
      }
    }

    // Evaluations stay in Screened until explicitly moved to Shortlisted
    for (const e of (evalsData || [])) {
      const cId = e.candidateId || e.id;
      if (!candStageMap.has(cId)) {
        updateStage(cId, 'Screened');
      }
    }

    // Applications with stages mapped to Client Pipeline stages
    for (const a of (applicationsData || [])) {
      const st = `${String(a.currentStage || a.stage || '')} ${String(a.currentRound || '')}`.toUpperCase();
      let mapped = '';
      if (st.includes('JOIN') || st.includes('HIRED')) mapped = 'Joined';
      else if (st.includes('SELECT') || st.includes('OFFER')) mapped = 'Selected';
      else if (st.includes('ROUND_3') || st.includes('ROUND 3') || st.includes('R3')) mapped = 'Round 3';
      else if (st.includes('ROUND_2') || st.includes('ROUND 2') || st.includes('R2')) mapped = 'Round 2';
      else if (st.includes('ROUND_1') || st.includes('ROUND 1') || st.includes('R1') || st.includes('INTERVIEW')) mapped = 'Round 1';
      else if (st.includes('SHORTLIST') || st.includes('TL_APPROVED') || st.includes('SUBMITTED')) mapped = 'Shortlisted';
      else if (st.includes('SOURCED') || st.includes('SCREEN') || st.includes('REVIEW') || st.includes('NEW_CV')) mapped = 'Screened';

      if (mapped) updateStage(a.candidate_id, mapped);
    }

    // Hiring activities from client shares
    for (const act of (activitiesData || [])) {
      const actStatus = String(act.status || '').toUpperCase();
      const round = String(act.interviewRound || '').toLowerCase();
      let mapped = '';
      if (actStatus.includes('JOIN') || actStatus.includes('HIRED')) mapped = 'Joined';
      else if (actStatus.includes('SELECT') || actStatus.includes('OFFER')) mapped = 'Selected';
      else if (actStatus.includes('INTERVIEW') || round.includes('round')) {
        if (round.includes('round 3') || round.includes('round3') || round.includes('final')) mapped = 'Round 3';
        else if (round.includes('round 2') || round.includes('round2') || round.includes('hr')) mapped = 'Round 2';
        else mapped = 'Round 1';
      } else if (actStatus.includes('CLIENT') || actStatus.includes('SHORTLIST')) {
        mapped = 'Shortlisted';
      }

      if (mapped) updateStage(act.candidateId, mapped);
    }

    const counts: Record<string, number> = Object.fromEntries(FUNNEL_STAGES.map(s => [s, 0]));
    for (const [, stage] of candStageMap.entries()) {
      if (counts[stage] !== undefined) {
        counts[stage]++;
      }
    }
    const unmappedDbCandidates = Math.max(0, candidateCount - candStageMap.size);
    counts['Screened'] = (counts['Screened'] || 0) + unmappedDbCandidates;

    const funnel = FUNNEL_STAGES.map(stage => ({ stage, value: counts[stage] || 0 }));

    res.status(200).json({
      success: true,
      stats: {
        totalJobs: formattedJobs.length,
        activeJobs: activeJobsCount,
        totalCandidates: Math.max(candidateCount, totalJobApplicants, candStageMap.size),
        totalEvaluated,
        submitCount,
        rejectCount,
        avgCompliance
      },
      jobs: formattedJobs,
      recentEvaluations,
      funnel
    });
  } catch (error: any) {
    console.error('[Dashboard Summary Controller Error]:', error);
    res.status(500).json({
      error: 'Failed to retrieve dashboard summary statistics',
      details: error.message || 'Unknown error'
    });
  }
};

function extractAnalyticsFilters(req: AuthRequest): AnalyticsFilterInput {
  const q = req.query || {};
  return {
    datePreset: q.datePreset ? String(q.datePreset) : q.days ? String(q.days) : undefined,
    dateFrom: q.dateFrom ? String(q.dateFrom) : undefined,
    dateTo: q.dateTo ? String(q.dateTo) : undefined,
    recruiterId: q.recruiterId ? String(q.recruiterId) : undefined,
    team: q.team ? String(q.team) : undefined,
    clientId: q.clientId ? String(q.clientId) : undefined,
    jobId: q.jobId ? String(q.jobId) : undefined,
    status: q.status ? String(q.status) : undefined,
  };
}

/**
 * GET /api/dashboard/analytics & GET /api/reports/analytics
 * Computes all 6 HireIQ operational & MIS sections strictly from persisted database records.
 */
export const getDashboardAnalyticsController = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const analytics = await buildHireIqAnalytics(
      {
        userId: req.user.userId,
        role: req.user.role,
        email: req.user.email,
        organizationId: req.user.organizationId,
        team: req.user.team,
        assignedTeams: req.user.assignedTeams,
        managerId: req.user.managerId,
      },
      extractAnalyticsFilters(req)
    );

    res.status(200).json({ success: true, ...analytics });
  } catch (err: any) {
    console.error('[HireIQ Analytics Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to compute HireIQ analytics' });
  }
};

/**
 * GET /api/reports/mis/export & GET /api/dashboard/mis/export
 * Generates Daily, Weekly, or Monthly CSV MIS reports strictly from database records.
 */
export const exportMisReportController = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const rawPeriod = String(req.query.period || 'daily').toLowerCase().trim();
    const period: 'daily' | 'weekly' | 'monthly' =
      rawPeriod === 'weekly' ? 'weekly' : rawPeriod === 'monthly' ? 'monthly' : 'daily';

    const { fileName, csv, data } = await generateMisCsvExport(
      {
        userId: req.user.userId,
        role: req.user.role,
        email: req.user.email,
        organizationId: req.user.organizationId,
        team: req.user.team,
        assignedTeams: req.user.assignedTeams,
        managerId: req.user.managerId,
      },
      {
        ...extractAnalyticsFilters(req),
        period,
      }
    );

    await recordActivityLog({
      organizationId: req.user.organizationId || 'org-tasknera',
      actorId: req.user.userId,
      actorEmail: req.user.email || null,
      actorRole: req.user.role || null,
      action: 'MIS_REPORT_EXPORTED',
      entityType: 'Report',
      summary: `Exported ${period.toUpperCase()} MIS report (${fileName})`,
      newValue: { period, fileName },
    }).catch(() => null);

    if (String(req.query.format || '').toLowerCase() === 'json') {
      res.status(200).json({ success: true, period, fileName, csv, data });
      return;
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('X-MIS-File-Name', fileName);
    res.status(200).send(csv);
  } catch (err: any) {
    console.error('[MIS Export Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to export MIS report' });
  }
};

