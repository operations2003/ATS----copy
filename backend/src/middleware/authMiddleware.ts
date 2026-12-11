import { Request, Response, NextFunction } from 'express';
import prisma from '../config/prisma';
import { verifyJwtToken } from '../utils/jwtUtils';

export type UserRole = 'SUPER_ADMIN' | 'CLIENT_ADMIN' | 'MANAGER' | 'TEAM_LEADER' | 'RECRUITER' | 'ADMIN' | 'MEMBER';

const INTERNAL_ORG_IDS = ['org-tasknera', '2935c7d6-af40-4215-bc36-87aa454aca1c'];

export interface AuthRequest extends Request {
  user?: {
    userId: string;
    id?: string;
    email: string;
    name?: string | null;
    role?: UserRole;
    team?: string | null;
    assignedTeams?: string[];
    managerId?: string | null;
    organizationId?: string;
    allowJdUpload?: boolean;
    createdAt?: Date | string;
  };
}

interface JwtDecoded {
  userId: string;
  email: string;
  role?: UserRole;
  organizationId?: string;
  allowJdUpload?: boolean;
}

interface CachedAuthIdentity {
  expiresAt: number;
  userId: string;
  email: string;
  name?: string | null;
  role: UserRole;
  team?: string | null;
  assignedTeams: string[];
  managerId?: string | null;
  organizationId: string;
  allowJdUpload: boolean;
  createdAt?: Date | string;
  isActive: boolean;
  orgSuspended: boolean;
}

const AUTH_CACHE_TTL_MS = 10_000;
const AUTH_CACHE_MAX_SIZE = 2000;
const AUTH_IDENTITY_CACHE = new Map<string, CachedAuthIdentity>();

export const invalidateAuthCache = (userId?: string, orgId?: string): void => {
  if (!userId && !orgId) {
    AUTH_IDENTITY_CACHE.clear();
    return;
  }
  for (const [k, v] of AUTH_IDENTITY_CACHE.entries()) {
    if ((userId && (k === userId || v.userId === userId)) || (orgId && v.organizationId === orgId)) {
      AUTH_IDENTITY_CACHE.delete(k);
    }
  }
};

export const protect = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authorization header missing or invalid format (Bearer token expected)' });
    return;
  }

  const token = authHeader.split(' ')[1];

  let decoded: JwtDecoded;
  try {
    decoded = verifyJwtToken<JwtDecoded>(token);
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
    return;
  }

  try {
    const cleanEmail = decoded.email ? decoded.email.toLowerCase().trim() : '';
    const cacheKey = decoded.userId || cleanEmail;
    const now = Date.now();
    const cached = cacheKey ? AUTH_IDENTITY_CACHE.get(cacheKey) : undefined;

    if (cached && now < cached.expiresAt) {
      if (!cached.isActive) {
        res.status(403).json({
          error: 'Your user account has been deactivated. Please contact your organization administrator.',
        });
        return;
      }
      if (cached.orgSuspended) {
        res.status(403).json({
          error: 'Your organization account has been suspended. Please contact your platform administrator.',
        });
        return;
      }
      req.user = {
        userId: cached.userId,
        id: cached.userId,
        email: cached.email,
        name: cached.name,
        role: cached.role,
        team: cached.team,
        assignedTeams: cached.assignedTeams,
        managerId: cached.managerId,
        organizationId: cached.organizationId,
        allowJdUpload: cached.allowJdUpload,
        createdAt: cached.createdAt,
      };
      next();
      return;
    }

    const isUuid = Boolean(
      decoded.userId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(decoded.userId)
    );

    const dbUser = await prisma.user.findFirst({
      where: {
        OR: [
          ...(isUuid ? [{ id: decoded.userId }] : []),
          ...(cleanEmail ? [{ email: cleanEmail }] : []),
        ],
      },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        team: true,
        assignedTeams: true,
        managerId: true,
        isActive: true,
        organizationId: true,
        allowJdUpload: true,
        createdAt: true,
      },
    });

    if (!dbUser) {
      res.status(401).json({ error: 'User account not found or has been removed' });
      return;
    }

    if (dbUser.isActive === false) {
      res.status(403).json({
        error: 'Your user account has been deactivated. Please contact your organization administrator.',
      });
      return;
    }

    const userRole = dbUser.role as UserRole;
    const orgId = dbUser.organizationId || 'org-tasknera';
    let allowJdUpload = userRole === 'SUPER_ADMIN' ? true : dbUser.allowJdUpload !== false;
    let orgSuspended = false;

    if (userRole !== 'SUPER_ADMIN' && orgId) {
      const org = await prisma.organization.findFirst({
        where: INTERNAL_ORG_IDS.includes(orgId)
          ? { id: { in: INTERNAL_ORG_IDS } }
          : { id: orgId },
        select: { status: true, subscriptionExpiry: true, allowJdUpload: true },
      });

      if (org) {
        if (org.allowJdUpload === false) {
          allowJdUpload = false;
        }
        if (org.status === 'SUSPENDED') {
          orgSuspended = true;
        }
      }
    }

    if (AUTH_IDENTITY_CACHE.size >= AUTH_CACHE_MAX_SIZE) {
      const oldest = AUTH_IDENTITY_CACHE.keys().next().value;
      if (oldest) AUTH_IDENTITY_CACHE.delete(oldest);
    }
    const cachedRecord: CachedAuthIdentity = {
      expiresAt: now + AUTH_CACHE_TTL_MS,
      userId: dbUser.id,
      email: dbUser.email,
      name: dbUser.name,
      role: userRole,
      team: dbUser.team || 'General',
      assignedTeams: Array.isArray((dbUser as any).assignedTeams) ? (dbUser as any).assignedTeams : [],
      managerId: (dbUser as any).managerId || null,
      organizationId: orgId,
      allowJdUpload,
      createdAt: dbUser.createdAt,
      isActive: true,
      orgSuspended,
    };
    AUTH_IDENTITY_CACHE.set(dbUser.id, cachedRecord);
    if (cacheKey && cacheKey !== dbUser.id) AUTH_IDENTITY_CACHE.set(cacheKey, cachedRecord);

    if (orgSuspended) {
      res.status(403).json({
        error: 'Your organization account has been suspended. Please contact your platform administrator.',
      });
      return;
    }

    req.user = {
      userId: dbUser.id,
      id: dbUser.id,
      email: dbUser.email,
      name: dbUser.name,
      role: userRole,
      team: dbUser.team || 'General',
      assignedTeams: Array.isArray((dbUser as any).assignedTeams) ? (dbUser as any).assignedTeams : [],
      managerId: (dbUser as any).managerId || null,
      organizationId: orgId,
      allowJdUpload,
      createdAt: dbUser.createdAt,
    };

    next();
  } catch (dbErr) {
    console.error('[Auth Middleware] Failed to verify user state in PostgreSQL:', dbErr);
    res.status(503).json({ error: 'Authentication service temporarily unavailable. Please retry.' });
  }
};

export const optionalProtect = async (req: AuthRequest, _res: Response, next: NextFunction): Promise<void> => {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.split(' ')[1];
    try {
      const decoded = verifyJwtToken<JwtDecoded>(token);
      const cleanEmail = decoded.email ? decoded.email.toLowerCase().trim() : '';
      const isUuid = Boolean(
        decoded.userId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(decoded.userId)
      );

      const dbUser = await prisma.user.findFirst({
        where: {
          OR: [
            ...(isUuid ? [{ id: decoded.userId }] : []),
            ...(cleanEmail ? [{ email: cleanEmail }] : []),
          ],
        },
        select: {
          id: true,
          email: true,
          role: true,
          organizationId: true,
          isActive: true,
          allowJdUpload: true,
          createdAt: true,
        },
      });

      if (dbUser && dbUser.isActive !== false) {
        req.user = {
          userId: dbUser.id,
          id: dbUser.id,
          email: dbUser.email,
          role: dbUser.role as UserRole,
          organizationId: dbUser.organizationId || 'org-tasknera',
          allowJdUpload: dbUser.role === 'SUPER_ADMIN' ? true : dbUser.allowJdUpload !== false,
          createdAt: dbUser.createdAt,
        };
      }
    } catch {
      // Ignore invalid/expired token in optional mode
    }
  }
  next();
};

/**
 * Role-Based Access Control (RBAC) authorization middleware
 * @param allowedRoles Array of roles permitted to access the route
 */
export const authorize = (...allowedRoles: UserRole[]) => {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Not authenticated' });
      return;
    }

    const userRole = req.user.role || 'MEMBER';

    // SUPER_ADMIN has full platform authorization for administrative routes
    if (userRole === 'SUPER_ADMIN') {
      next();
      return;
    }

    // If route allows ADMIN, both SUPER_ADMIN and CLIENT_ADMIN qualify
    if (allowedRoles.includes('ADMIN') && (userRole === 'CLIENT_ADMIN' || userRole === 'ADMIN')) {
      next();
      return;
    }

    if (!allowedRoles.includes(userRole)) {
      res.status(403).json({
        error: `Forbidden: Access restricted. Role "${userRole}" is not authorized for this resource.`,
        requiredRoles: allowedRoles,
      });
      return;
    }

    next();
  };
};

/**
 * Middleware: Verify that authenticated user has permission to create or upload JDs.
 * - SUPER_ADMIN is always permitted.
 * - For Client Admin & Recruiters: both organization.allowJdUpload and user.allowJdUpload must not be false.
 */
export const checkJdUploadPermission = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  if (!req.user) {
    res.status(401).json({ error: 'Not authenticated' });
    return;
  }

  if (req.user.role === 'SUPER_ADMIN') {
    next();
    return;
  }

  let allowed = req.user.allowJdUpload !== false;

  const orgId = req.user.organizationId;
  if (allowed && orgId) {
    try {
      const org = await prisma.organization.findFirst({
        where: INTERNAL_ORG_IDS.includes(orgId)
          ? { id: { in: INTERNAL_ORG_IDS } }
          : { id: orgId },
        select: { allowJdUpload: true },
      });
      if (org && org.allowJdUpload === false) {
        allowed = false;
      }
    } catch (err) {
      console.error('[Auth Middleware] JD permission org lookup failed:', err);
      res.status(503).json({ error: 'Unable to verify JD upload permissions. Please retry.' });
      return;
    }
  }

  if (!allowed) {
    res.status(403).json({
      error:
        'JD Upload Permission is disabled for your client account. Only the Super Admin is authorized to upload and manage Job Descriptions for this organization.',
      code: 'JD_UPLOAD_PERMISSION_DENIED',
    });
    return;
  }

  next();
};
