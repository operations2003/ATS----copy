import { Router } from 'express';
import { protect } from '../middleware/authMiddleware';
import { requirePermission } from '../services/rbacService';
import {
  createTaskController,
  deleteTaskController,
  getTaskLookupsController,
  getTaskRemindersController,
  getTaskSettingsController,
  listTasksController,
  saveTaskSettingsController,
  syncTaskTriggersController,
  updateTaskController,
} from '../controllers/taskController';

const router = Router();

router.get('/', protect, requirePermission('TASKS.READ_OWN'), listTasksController);
router.get('/reminders', protect, requirePermission('TASKS.READ_OWN'), getTaskRemindersController);
router.get('/lookups', protect, requirePermission('TASKS.READ_OWN'), getTaskLookupsController);
router.get('/settings', protect, requirePermission('TASKS.READ_OWN'), getTaskSettingsController);
router.put('/settings', protect, requirePermission('TASKS.ASSIGN_OTHERS'), saveTaskSettingsController);
router.post('/sync-triggers', protect, requirePermission('TASKS.CREATE'), syncTaskTriggersController);
router.post('/', protect, requirePermission('TASKS.CREATE'), createTaskController);
router.patch('/:id', protect, requirePermission('TASKS.EDIT'), updateTaskController);
router.put('/:id', protect, requirePermission('TASKS.EDIT'), updateTaskController);
router.delete('/:id', protect, requirePermission('TASKS.DELETE'), deleteTaskController);

export default router;
