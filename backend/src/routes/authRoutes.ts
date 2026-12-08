import { Router } from 'express';
import { signup, signin, googleSignin, getMe, changePassword, subscriptionInquiry } from '../controllers/authController';
import { protect } from '../middleware/authMiddleware';
import { createRateLimiter } from '../middleware/securityMiddleware';

const router = Router();

const AUTH_RATE_LIMIT_MAX = parseInt(process.env.AUTH_RATE_LIMIT_MAX || '120', 10);

const authRateLimit = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: AUTH_RATE_LIMIT_MAX,
  keyPrefix: 'auth',
  // Scope by IP + normalized account identifier so concurrent office recruiters sharing NAT IP don't lock each other out
  keyGenerator: (req) => {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const ip = forwarded || req.ip || 'unknown';
    const email = String(req.body?.email || '').toLowerCase().trim();
    return email ? `${ip}:${email}` : `${ip}:anon`;
  },
});

// Auth Endpoints
router.post('/signup', authRateLimit, signup);
router.post('/signin', authRateLimit, signin);
router.post('/google', authRateLimit, googleSignin);
router.get('/me', protect, getMe);
router.patch('/change-password', authRateLimit, protect, changePassword);
router.post('/subscription-inquiry', protect, subscriptionInquiry);

export default router;
