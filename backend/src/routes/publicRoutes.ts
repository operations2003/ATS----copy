import { Router } from 'express';
import {
  getPublicJobByToken,
  applyPublicCandidate,
} from '../controllers/publicCandidateController';
import { createDocumentUpload, createRateLimiter } from '../middleware/securityMiddleware';

const upload = createDocumentUpload({ maxFileSizeMb: 15, maxFiles: 5 });
const publicRateLimit = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 60,
  keyPrefix: 'public_apply',
});

const router = Router();

// Public: View Job information by public token
router.get('/jobs/:token', publicRateLimit, getPublicJobByToken);

// Public: Apply to Job using public token with resume upload
router.post('/jobs/:token/apply', publicRateLimit, upload.any(), applyPublicCandidate);

export default router;
