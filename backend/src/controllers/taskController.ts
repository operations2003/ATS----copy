import { Response } from 'express';
import { AuthRequest } from '../middleware/authMiddleware';
import prisma from '../config/prisma';
import { buildOrgFilter, isSuperAdminUser } from '../utils/orgUtils';
import {
  TASK_TYPES,
  createManualTaskForCaller,
  deleteTaskForCaller,
  getTaskReminderSettings,
  isTaskManagerRole,
  listTasksForCaller,
  saveTaskReminderSettings,
  sweepTimeBasedTaskTriggers,
  updateTaskForCaller,
} from '../services/taskService';

export const listTasksController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const result = await listTasksForCaller(
      {
        userId: req.user.userId,
        email: req.user.email,
        role: req.user.role,
        organizationId: req.user.organizationId,
      },
      {
        view: req.query.view ? String(req.query.view) : 'my',
        status: req.query.status ? String(req.query.status) : undefined,
        taskType: req.query.taskType ? String(req.query.taskType) : undefined,
        priority: req.query.priority ? String(req.query.priority) : undefined,
        assignedToId: req.query.assignedToId ? String(req.query.assignedToId) : undefined,
        triggerType: req.query.triggerType ? String(req.query.triggerType) : undefined,
        candidateId: req.query.candidateId ? String(req.query.candidateId) : undefined,
        jobId: req.query.jobId ? String(req.query.jobId) : undefined,
        applicationId: req.query.applicationId ? String(req.query.applicationId) : undefined,
        clientId: req.query.clientId ? String(req.query.clientId) : undefined,
        dueFilter: req.query.dueFilter ? String(req.query.dueFilter) : undefined,
        search: req.query.search ? String(req.query.search) : undefined,
        sync: req.query.sync === '1' || req.query.sync === 'true',
      }
    );

    res.status(200).json({
      success: true,
      ...result,
      taskTypes: TASK_TYPES,
    });
  } catch (err: any) {
    console.error('[List Tasks Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to load tasks' });
  }
};

export const getTaskRemindersController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const result = await listTasksForCaller(
      {
        userId: req.user.userId,
        email: req.user.email,
        role: req.user.role,
        organizationId: req.user.organizationId,
      },
      { view: 'my' }
    );

    const reminders = result.tasks.filter((t) => t.isOverdue || t.isReminderDue || t.isDueToday);
    res.status(200).json({
      success: true,
      reminders,
      overdueCount: result.summary.overdue,
      dueRemindersCount: result.summary.dueReminders,
      dueTodayCount: result.summary.dueToday,
    });
  } catch (err: any) {
    console.error('[Task Reminders Error]:', err);
    res.status(500).json({ error: 'Failed to load task reminders' });
  }
};

export const getTaskLookupsController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const callerOrg = req.user.organizationId || 'org-tasknera';
    const superAdmin = isSuperAdminUser(req.user);
    const manager = isTaskManagerRole(req.user);
    const orgWhere = superAdmin ? {} : { organizationId: buildOrgFilter(callerOrg) };

    const [users, jobs, candidates, applications, clients] = await Promise.all([
      prisma.user
        .findMany({
          where: { ...orgWhere, isActive: true },
          select: { id: true, name: true, email: true, role: true, customRole: true },
          orderBy: [{ name: 'asc' }, { email: 'asc' }],
          take: 200,
        })
        .catch(() => []),
      prisma.job
        .findMany({
          where: orgWhere,
          select: { id: true, jobCode: true, position: true, client: true, clientId: true, status: true },
          orderBy: { created_at: 'desc' },
          take: 200,
        })
        .catch(() => []),
      prisma.candidate
        .findMany({
          where: orgWhere,
          select: {
            id: true,
            candidateCode: true,
            name: true,
            email: true,
            current_title: true,
            created_by: true,
            user: { select: { id: true, name: true, email: true, role: true } },
          },
          orderBy: { created_at: 'desc' },
          take: 300,
        })
        .catch(() => []),
      prisma.candidateApplication
        .findMany({
          where: { ...orgWhere, status: { not: 'archived_orphan' } },
          select: {
            id: true,
            applicationCode: true,
            currentStage: true,
            candidate_id: true,
            job_id: true,
            assignedRecruiterId: true,
            assignedRecruiter: { select: { id: true, name: true, email: true, role: true } },
            candidate: {
              select: {
                id: true,
                name: true,
                candidateCode: true,
                user: { select: { id: true, name: true, email: true, role: true } },
              },
            },
            job: { select: { id: true, position: true, client: true, jobCode: true } },
          },
          orderBy: { updated_at: 'desc' },
          take: 300,
        })
        .catch(() => []),
      prisma.client
        .findMany({
          where: orgWhere,
          select: { id: true, clientCode: true, name: true },
          orderBy: { name: 'asc' },
          take: 200,
        })
        .catch(() => []),
    ]);

    res.status(200).json({
      success: true,
      isManager: manager,
      taskTypes: TASK_TYPES,
      users,
      jobs,
      candidates,
      applications,
      clients,
    });
  } catch (err: any) {
    console.error('[Task Lookups Error]:', err);
    res.status(500).json({ error: 'Failed to load task linking lookups' });
  }
};

export const getTaskSettingsController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const callerOrg = req.user.organizationId || 'org-tasknera';
    const settings = await getTaskReminderSettings(callerOrg);
    res.status(200).json({
      success: true,
      settings,
      canConfigure: isTaskManagerRole(req.user),
    });
  } catch (err: any) {
    console.error('[Get Task Settings Error]:', err);
    res.status(500).json({ error: 'Failed to load task reminder configuration' });
  }
};

export const saveTaskSettingsController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (!isTaskManagerRole(req.user)) {
      res.status(403).json({ error: 'Only administrators or managers can update organization reminder settings.' });
      return;
    }
    const callerOrg = req.user.organizationId || 'org-tasknera';
    const updated = await saveTaskReminderSettings(
      callerOrg,
      {
        userId: req.user.userId,
        email: req.user.email,
        role: req.user.role,
        organizationId: callerOrg,
      },
      req.body || {}
    );
    res.status(200).json({ success: true, settings: updated });
  } catch (err: any) {
    console.error('[Save Task Settings Error]:', err);
    res.status(500).json({ error: err?.message || 'Failed to save task reminder configuration' });
  }
};

export const syncTaskTriggersController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    const callerOrg = req.user.organizationId || 'org-tasknera';
    const summary = await sweepTimeBasedTaskTriggers(
      callerOrg,
      {
        userId: req.user.userId,
        email: req.user.email,
        role: req.user.role,
        organizationId: callerOrg,
      },
      true
    );
    res.status(200).json({ success: true, ...summary });
  } catch (err: any) {
    console.error('[Sync Task Triggers Error]:', err);
    res.status(500).json({ error: 'Failed to sync time-based task triggers' });
  }
};

export const createTaskController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const task = await createManualTaskForCaller(
      {
        userId: req.user.userId,
        email: req.user.email,
        role: req.user.role,
        organizationId: req.user.organizationId,
      },
      req.body || {}
    );

    res.status(201).json({ success: true, task });
  } catch (err: any) {
    const status = err?.statusCode || (/Forbidden/i.test(String(err?.message)) ? 403 : 400);
    res.status(status).json({ error: err?.message || 'Failed to create task' });
  }
};

export const updateTaskController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const taskId = String(req.params.id || '').trim();
    if (!taskId) {
      res.status(400).json({ error: 'Task ID is required' });
      return;
    }

    const task = await updateTaskForCaller(
      {
        userId: req.user.userId,
        email: req.user.email,
        role: req.user.role,
        organizationId: req.user.organizationId,
      },
      taskId,
      req.body || {}
    );

    res.status(200).json({ success: true, task });
  } catch (err: any) {
    const status = err?.statusCode || (/Forbidden/i.test(String(err?.message)) ? 403 : 400);
    res.status(status).json({ error: err?.message || 'Failed to update task' });
  }
};

export const deleteTaskController = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user?.userId) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    const taskId = String(req.params.id || '').trim();
    if (!taskId) {
      res.status(400).json({ error: 'Task ID is required' });
      return;
    }

    await deleteTaskForCaller(
      {
        userId: req.user.userId,
        email: req.user.email,
        role: req.user.role,
        organizationId: req.user.organizationId,
      },
      taskId
    );

    res.status(200).json({ success: true, message: 'Task deleted' });
  } catch (err: any) {
    const status = err?.statusCode || (/Forbidden/i.test(String(err?.message)) ? 403 : 400);
    res.status(status).json({ error: err?.message || 'Failed to delete task' });
  }
};
