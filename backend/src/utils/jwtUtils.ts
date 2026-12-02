import jwt from 'jsonwebtoken';

export const getJwtSecret = (): string => {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.trim().length < 16) {
    throw new Error('Server configuration error: JWT_SECRET environment variable must be configured.');
  }
  return secret;
};

export const signJwtToken = (
  payload: Record<string, any>,
  expiresIn: string = process.env.JWT_EXPIRES_IN || '24h'
): string => {
  return jwt.sign(payload, getJwtSecret(), {
    algorithm: 'HS256',
    expiresIn: expiresIn as any,
  });
};

export const verifyJwtToken = <T = any>(token: string): T => {
  return jwt.verify(token, getJwtSecret(), {
    algorithms: ['HS256'],
  }) as T;
};
