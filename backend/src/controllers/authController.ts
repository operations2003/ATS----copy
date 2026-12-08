import { Request, Response } from 'express';
import { randomBytes } from 'crypto';
import { OAuth2Client } from 'google-auth-library';
import prisma from '../config/prisma';
import { AuthRequest, UserRole } from '../middleware/authMiddleware';
import { calculateSubscriptionStatus, SubscriptionStatusInfo } from '../utils/subscriptionUtils';
import { signJwtToken } from '../utils/jwtUtils';
import { hashPasswordAsync, verifyPasswordAsync } from '../utils/passwordPool';

const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);
const INTERNAL_ORG_IDS = ['org-tasknera', '2935c7d6-af40-4215-bc36-87aa454aca1c'];

const generateToken = (userId: string, email: string, role: UserRole, organizationId: string = 'org-tasknera'): string => {
  return signJwtToken({ userId, email, role, organizationId });
};

export { SubscriptionStatusInfo, calculateSubscriptionStatus };

/**
 * Optionally seed initial admin account if SEED_ADMIN_EMAIL & SEED_ADMIN_PASSWORD env vars
 * are configured and the account does not yet exist in PostgreSQL.
 */
export const ensureDefaultAdmin = async (): Promise<void> => {
  try {
    const seedEmail = process.env.SEED_ADMIN_EMAIL?.toLowerCase().trim();
    const seedPassword = process.env.SEED_ADMIN_PASSWORD;
    if (!seedEmail || !seedPassword) {
      return;
    }

    const existing = await prisma.user.findUnique({ where: { email: seedEmail } });
    if (!existing) {
      const hashedPassword = await hashPasswordAsync(seedPassword, 10);
      await prisma.user.create({
        data: {
          name: 'Super Admin',
          email: seedEmail,
          password: hashedPassword,
          role: 'SUPER_ADMIN' as any,
          organizationId: 'org-tasknera',
          isActive: true,
          allowJdUpload: true,
        } as any,
      });
      console.log(`[Auth] Initialized seed SUPER_ADMIN account (${seedEmail}).`);
    }
  } catch (err) {
    console.error('[Auth] Failed to check seed admin account:', err);
  }
};

// @desc    Register a new user with 14-day free trial
// @route   POST /api/auth/signup
// @access  Public
export const signup = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, email, password, companyName, role } = req.body;

    if (!email || !password) {
      res.status(400).json({ error: 'Please provide email and password' });
      return;
    }

    const cleanEmail = email.toLowerCase().trim();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(cleanEmail)) {
      res.status(400).json({ error: 'Please provide a valid email address' });
      return;
    }

    if (String(password).length < 8) {
      res.status(400).json({ error: 'Password must be at least 8 characters long' });
      return;
    }

    // Check if user already exists
    const existingUser = await prisma.user.findUnique({
      where: { email: cleanEmail }
    });

    if (existingUser) {
      res.status(400).json({ error: 'An account with this email already exists. Please sign in.' });
      return;
    }

    const hashedPassword = await hashPasswordAsync(String(password), 10);

    const displayName = (name || cleanEmail.split('@')[0]).trim();
    const orgName = (companyName || `${displayName}'s Workspace`).trim();

    // 14 days free trial expiry
    const trialStart = new Date();
    const trialExpiry = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);

    // Create organization for this new user with 14-day free trial
    const newOrg = await prisma.organization.create({
      data: {
        name: orgName,
        companyEmail: cleanEmail,
        status: 'ACTIVE',
        subscriptionPlan: 'FREE_TRIAL',
        billingCycle: 'monthly',
        subscriptionStart: trialStart,
        subscriptionExpiry: trialExpiry,
        maxUsers: 5,
        maxRecruiters: 5,
        maxActiveJobs: 20,
        maxResumesPerMonth: 500,
        allowJdUpload: true
      }
    });

    // Default self-signup role to CLIENT_ADMIN so they can manage their workspace
    const assignedRole: UserRole = (role === 'RECRUITER' || role === 'MEMBER') ? (role as UserRole) : 'CLIENT_ADMIN';

    // Create user in database
    const newUser = await prisma.user.create({
      data: {
        name: displayName,
        email: cleanEmail,
        password: hashedPassword,
        role: assignedRole,
        organizationId: newOrg.id,
        allowJdUpload: true,
        isActive: true
      }
    });

    const token = generateToken(newUser.id, newUser.email, newUser.role as UserRole, newOrg.id);

    const subscription: SubscriptionStatusInfo = {
      isSubscribed: false,
      isTrial: true,
      isExpired: false,
      daysLeft: 14,
      plan: 'FREE_TRIAL',
      expiresAt: trialExpiry.toISOString()
    };

    res.status(201).json({
      message: 'Account created successfully with a 14-day free trial',
      token,
      user: {
        id: newUser.id,
        name: newUser.name,
        email: newUser.email,
        role: newUser.role,
        organizationId: newOrg.id,
        allowJdUpload: true,
        createdAt: newUser.createdAt,
        subscription
      }
    });
  } catch (error: any) {
    console.error('[Auth] Signup Error:', error);
    res.status(500).json({ error: 'Server error during signup' });
  }
};

// @desc    Authenticate user & get token
// @route   POST /api/auth/signin
// @access  Public
export const signin = async (req: Request, res: Response): Promise<void> => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      res.status(400).json({ error: 'Please provide email and password' });
      return;
    }

    const cleanEmail = email.toLowerCase().trim();

    // Query authoritative user record from PostgreSQL
    const user = await prisma.user.findUnique({
      where: { email: cleanEmail },
    });

    if (!user) {
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }

    if (user.isActive === false) {
      res.status(403).json({
        error: 'Your user account has been deactivated. Please contact your organization administrator.',
      });
      return;
    }

    // Compare submitted password against hashed database password (off main event loop)
    const isMatch = await verifyPasswordAsync(String(password), user.password);
    if (!isMatch) {
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }

    const orgId = user.organizationId || 'org-tasknera';
    const userRole = user.role as UserRole;
    let userAllowJdUpload = userRole === 'SUPER_ADMIN' ? true : user.allowJdUpload !== false;

    if (userRole !== 'SUPER_ADMIN' && orgId) {
      const org = await prisma.organization.findFirst({
        where: INTERNAL_ORG_IDS.includes(orgId)
          ? { id: { in: INTERNAL_ORG_IDS } }
          : { id: orgId },
        select: { status: true, allowJdUpload: true },
      });
      if (org) {
        if (org.status === 'SUSPENDED') {
          res.status(403).json({
            error: 'Your organization account has been suspended. Please contact your platform administrator.',
          });
          return;
        }
        if (org.allowJdUpload === false) {
          userAllowJdUpload = false;
        }
      }
    }

    const token = generateToken(user.id, user.email, userRole, orgId);
    const subscription = await calculateSubscriptionStatus(user);

    res.status(200).json({
      message: 'Signed in successfully',
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: userRole,
        teamId: user.teamId,
        organizationId: orgId,
        allowJdUpload: userAllowJdUpload,
        createdAt: user.createdAt,
        subscription,
      },
    });
  } catch (error) {
    console.error('Signin Error:', error);
    res.status(500).json({ error: 'Server error during signin' });
  }
};

// @desc    Get current logged in user profile
// @route   GET /api/auth/me
export const getMe = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user) {
      res.status(401).json({ error: 'Not authorized' });
      return;
    }

    let user: any = null;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.user.userId || '');
    
    if (isUuid) {
      user = await prisma.user.findUnique({
        where: { id: req.user.userId },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          teamId: true,
          organizationId: true,
          allowJdUpload: true,
          createdAt: true,
          updatedAt: true
        }
      });
    }

    if (!user && req.user.email) {
      user = await prisma.user.findUnique({
        where: { email: req.user.email.toLowerCase().trim() },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          teamId: true,
          organizationId: true,
          allowJdUpload: true,
          createdAt: true,
          updatedAt: true
        }
      });
    }

    if (!user) {
      res.status(404).json({ error: 'User not found in database' });
      return;
    }

    if (user.role === 'SUPER_ADMIN') {
      user.allowJdUpload = true;
    } else {
      let isAllowed = user.allowJdUpload !== false;
      if (user.organizationId) {
        try {
          const org = await prisma.organization.findUnique({
            where: { id: user.organizationId },
            select: { allowJdUpload: true }
          });
          if (org && org.allowJdUpload === false) {
            isAllowed = false;
          }
        } catch {}
      }
      user.allowJdUpload = isAllowed;
    }

    const subscription = await calculateSubscriptionStatus(user);

    res.status(200).json({ user: { ...user, subscription } });
  } catch (error) {
    console.error('GetMe Error:', error);
    res.status(500).json({ error: 'Server error fetching user profile' });
  }
};

// @desc    Authenticate with Google OAuth
// @route   POST /api/auth/google
export const googleSignin = async (req: Request, res: Response): Promise<void> => {
  try {
    const { idToken } = req.body;

    if (!idToken) {
      res.status(400).json({ error: 'Google ID token is required' });
      return;
    }

    // Verify the Google ID token
    let payload: any;
    try {
      const ticket = await googleClient.verifyIdToken({
        idToken,
        audience: process.env.GOOGLE_CLIENT_ID,
      });
      payload = ticket.getPayload();
    } catch (verifyErr) {
      console.error('[AuthController] Google token verification failed:', verifyErr);
      res.status(401).json({ error: 'Invalid Google token. Please try signing in again.' });
      return;
    }

    if (!payload || !payload.email || payload.email_verified !== true) {
      res.status(401).json({ error: 'Google account email must be verified.' });
      return;
    }

    const cleanEmail = payload.email.toLowerCase().trim();

    // Verify user exists in database or create new user with 14-day free trial
    let user = await prisma.user.findUnique({ where: { email: cleanEmail } });

    if (!user) {
      const trialStart = new Date();
      const trialExpiry = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
      const displayName = payload.name || cleanEmail.split('@')[0];
      const orgName = `${displayName}'s Workspace`;

      const newOrg = await prisma.organization.create({
        data: {
          name: orgName,
          companyEmail: cleanEmail,
          status: 'ACTIVE',
          subscriptionPlan: 'FREE_TRIAL',
          billingCycle: 'monthly',
          subscriptionStart: trialStart,
          subscriptionExpiry: trialExpiry,
          maxUsers: 5,
          maxRecruiters: 5,
          maxActiveJobs: 20,
          maxResumesPerMonth: 500,
          allowJdUpload: true
        }
      });

      const randomPassword = await hashPasswordAsync(randomBytes(24).toString('hex'), 10);
      user = await prisma.user.create({
        data: {
          name: displayName,
          email: cleanEmail,
          password: randomPassword,
          role: 'CLIENT_ADMIN',
          organizationId: newOrg.id,
          allowJdUpload: true,
          isActive: true
        }
      });
    }

    if (user.isActive === false) {
      res.status(403).json({
        error: 'Your user account has been deactivated. Please contact your organization administrator.',
      });
      return;
    }

    const orgId = user.organizationId || 'org-tasknera';
    if (user.role !== 'SUPER_ADMIN' && orgId) {
      const org = await prisma.organization.findFirst({
        where: INTERNAL_ORG_IDS.includes(orgId)
          ? { id: { in: INTERNAL_ORG_IDS } }
          : { id: orgId },
        select: { status: true },
      });
      if (org?.status === 'SUSPENDED') {
        res.status(403).json({
          error: 'Your organization account has been suspended. Please contact your platform administrator.',
        });
        return;
      }
    }

    const token = generateToken(user.id, user.email, user.role as UserRole, orgId);
    const subscription = await calculateSubscriptionStatus(user);

    res.status(200).json({
      message: 'Google authentication successful',
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        avatarUrl: payload.picture || null,
        teamId: user.teamId,
        organizationId: user.organizationId || 'org-tasknera',
        createdAt: user.createdAt,
        subscription
      }
    });
  } catch (error) {
    console.error('Google Auth Error:', error);
    res.status(500).json({ error: 'Server error during Google authentication' });
  }
};

// @desc    Change / update user password
// @route   PATCH /api/auth/change-password
// @access  Private
export const changePassword = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }

    const { currentPassword, newPassword } = req.body;

    if (!newPassword || String(newPassword).length < 8) {
      res.status(400).json({ error: 'New password must be at least 8 characters long' });
      return;
    }

    const targetUser = await prisma.user.findFirst({
      where: {
        OR: [
          ...(req.user.userId ? [{ id: req.user.userId }] : []),
          ...(req.user.email ? [{ email: req.user.email.toLowerCase().trim() }] : [])
        ]
      }
    });

    if (!targetUser) {
      res.status(404).json({ error: 'User not found in database' });
      return;
    }

    if (!currentPassword || typeof currentPassword !== 'string') {
      res.status(400).json({ error: 'Current password is required to change your password.' });
      return;
    }

    const isMatch = await verifyPasswordAsync(currentPassword, targetUser.password);
    if (!isMatch) {
      res.status(400).json({ error: 'Current password is incorrect' });
      return;
    }

    const hashedPassword = await hashPasswordAsync(String(newPassword), 10);

    await prisma.user.update({
      where: { id: targetUser.id },
      data: { password: hashedPassword }
    });

    res.status(200).json({
      success: true,
      message: 'Password updated successfully'
    });
  } catch (error: any) {
    console.error('[AuthController] Error changing password:', error);
    res.status(500).json({ error: error.message || 'Failed to update password' });
  }
};

// @desc    Submit subscription plan inquiry or upgrade request
// @route   POST /api/auth/subscription-inquiry
// @access  Private
export const subscriptionInquiry = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.user) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }

    const { plan, phone, notes } = req.body;

    // Log subscription inquiry in AuditLog
    try {
      await prisma.auditLog.create({
        data: {
          action: 'SUBSCRIPTION_UPGRADE_INQUIRY',
          organizationId: req.user.organizationId !== 'org-tasknera' ? req.user.organizationId : null,
          details: {
            userEmail: req.user.email,
            selectedPlan: plan || 'PROFESSIONAL',
            phone: phone || null,
            notes: notes || null,
            requestedAt: new Date().toISOString()
          }
        }
      });
    } catch (auditErr) {
      console.warn('[Auth] Audit log creation failed for subscription inquiry:', auditErr);
    }

    res.status(200).json({
      success: true,
      message: 'Your subscription upgrade request has been submitted! Our team will contact you shortly.'
    });
  } catch (error: any) {
    console.error('[Auth] Error submitting subscription inquiry:', error);
    res.status(500).json({ error: error.message || 'Failed to submit inquiry' });
  }
};
