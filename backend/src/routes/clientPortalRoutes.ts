import { Router } from 'express';
import { protect, checkJdUploadPermission } from '../middleware/authMiddleware';
import {
  getClientPortals,
  saveClientPortal,
  assignClientPortal,
  deleteClientPortal,
  updateClientPortal,
  getPublicClientPortal,
  addJdToClientPortalPublic,
  addJdToClientPortalAuth,
  deleteJdFromClientPortal,
  getClientPortalJds,
  getClientJdCandidates,
  deleteClientJdCandidate,
  updateClientJdCandidateDecision,
  updateJdPipelineStages
} from '../controllers/clientPortalController';

const router = Router();

// Public client portal endpoints
router.get('/share/:token', getPublicClientPortal);
router.post('/share/:token/jds', addJdToClientPortalPublic);

// Authenticated client portal endpoints
router.get('/', protect, getClientPortals);
router.post('/', protect, saveClientPortal);
router.post('/assign', protect, assignClientPortal);
router.get('/:id/jds', protect, getClientPortalJds);
router.post('/:id/jds', protect, checkJdUploadPermission, addJdToClientPortalAuth);
router.patch('/:id/jds/:jdId/pipeline-stages', protect, checkJdUploadPermission, updateJdPipelineStages);
router.delete('/:id/jds/:jdId', protect, deleteJdFromClientPortal);
router.get('/:id/jds/:jdId/candidates', protect, getClientJdCandidates);
router.delete('/:id/jds/:jdId/candidates/:candidateId', protect, deleteClientJdCandidate);
router.post('/:id/jds/:jdId/decision', protect, updateClientJdCandidateDecision);
router.put('/:id', protect, updateClientPortal);
router.delete('/:id', protect, deleteClientPortal);

export default router;
