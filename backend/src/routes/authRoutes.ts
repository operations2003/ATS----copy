import { Router } from 'express';
import { signup, signin, googleSignin, getMe, changePassword, subscriptionInquiry } from '../controllers/authController';
import { protect } from '../middleware/authMiddleware';
import { createRateLimiter } from '../middleware/securityMiddleware';

const router = Router();

const authRateLimit = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 40,
  keyPrefix: 'auth',
});

// Auth Endpoints
router.post('/signup', authRateLimit, signup);
router.post('/signin', authRateLimit, signin);
router.post('/google', authRateLimit, googleSignin);
router.get('/me', protect, getMe);
router.patch('/change-password', authRateLimit, protect, changePassword);
router.post('/subscription-inquiry', protect, subscriptionInquiry);

export default router;
