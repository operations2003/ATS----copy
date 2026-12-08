import { Request, Response, NextFunction } from 'express';
import path from 'path';
import multer from 'multer';

const ALLOWED_DOC_EXTENSIONS = new Set(['.pdf', '.docx', '.doc', '.txt']);
const ALLOWED_DOC_MIMES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'application/octet-stream', // Allow when paired with verified document extension below
]);

export const securityHeadersMiddleware = (
  _req: Request,
  res: Response,
  next: NextFunction
): void => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
};

export function createRateLimiter(options: {
  windowMs: number;
  maxRequests: number;
  keyPrefix: string;
  keyGenerator?: (req: Request) => string;
}) {
  const hits = new Map<string, { count: number; resetAt: number }>();

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const ip = forwarded || req.ip || 'unknown';
    const keyPart = options.keyGenerator ? options.keyGenerator(req) : ip;
    const key = `${options.keyPrefix}:${keyPart || ip}`;

    const entry = hits.get(key);
    if (!entry || now > entry.resetAt) {
      hits.set(key, { count: 1, resetAt: now + options.windowMs });
      // Bound map growth in long-running Node processes
      if (hits.size > 5000) {
        for (const [k, v] of hits.entries()) {
          if (now > v.resetAt) hits.delete(k);
        }
        if (hits.size > 5000) {
          const firstKey = hits.keys().next().value;
          if (firstKey) hits.delete(firstKey);
        }
      }
      next();
      return;
    }

    if (entry.count >= options.maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        error: 'Too many requests. Please try again shortly.',
      });
      return;
    }

    entry.count += 1;
    next();
  };
}

export function createDocumentUpload(options?: {
  maxFileSizeMb?: number;
  maxFiles?: number;
}) {
  const maxFileSize = (options?.maxFileSizeMb ?? 25) * 1024 * 1024;
  const maxFiles = options?.maxFiles ?? 50;

  return multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: maxFileSize,
      files: maxFiles,
    },
    fileFilter: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase();
      const mime = String(file.mimetype || '').toLowerCase().trim();
      if (!ALLOWED_DOC_EXTENSIONS.has(ext)) {
        cb(new Error(`Unsupported file extension "${ext || 'unknown'}". Allowed: .pdf, .docx, .doc, .txt`));
        return;
      }
      if (mime && !ALLOWED_DOC_MIMES.has(mime)) {
        cb(new Error(`Unsupported file content type "${mime}".`));
        return;
      }
      cb(null, true);
    },
  });
}

export const globalErrorHandler = (
  err: any,
  _req: Request,
  res: Response,
  _next: NextFunction
): void => {
  if (err?.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'Invalid JSON request payload.' });
    return;
  }

  if (err instanceof multer.MulterError) {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    res.status(status).json({ error: err.message || 'File upload limit exceeded.' });
    return;
  }

  if (err?.message && (err.message.startsWith('Unsupported file') || err.message.includes('CORS'))) {
    res.status(400).json({ error: err.message });
    return;
  }

  console.error('[Express Unhandled Error]:', err);
  res.status(err?.status && err.status >= 400 && err.status < 600 ? err.status : 500).json({
    error: 'Internal server error',
  });
};
