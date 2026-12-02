/**
 * Backend URL resolution utility for Next.js Server & Client components.
 */

/**
 * Resolves the backend base URL for server-side Next.js route handlers.
 * Prefers BACKEND_API_URL, then NEXT_PUBLIC_API_URL, then localhost in development.
 * Fails closed in production if unconfigured or pointing to localhost.
 */
export function getBackendBaseUrl(): string {
  const serverUrl = process.env.BACKEND_API_URL;
  const publicUrl = process.env.NEXT_PUBLIC_API_URL;
  const candidate = (serverUrl && serverUrl.trim()) || (publicUrl && publicUrl.trim()) || '';
  const isCloudRuntime = Boolean(
    process.env.VERCEL || process.env.RAILWAY_ENVIRONMENT || process.env.RENDER
  );

  if (candidate) {
    const cleaned = candidate.replace(/\/+$/, '');
    const isLocal = cleaned.includes('localhost') || cleaned.includes('127.0.0.1');
    if (!isCloudRuntime || !isLocal) {
      return cleaned.endsWith('/api') ? cleaned : `${cleaned}/api`;
    }
    if (publicUrl && publicUrl.trim() && !publicUrl.includes('localhost') && !publicUrl.includes('127.0.0.1')) {
      const cleanedPublic = publicUrl.trim().replace(/\/+$/, '');
      return cleanedPublic.endsWith('/api') ? cleanedPublic : `${cleanedPublic}/api`;
    }
    throw new Error('BACKEND_API_URL must not point to localhost in deployed environments.');
  }

  if (!isCloudRuntime) {
    return 'http://127.0.0.1:5000/api';
  }

  throw new Error('BACKEND_API_URL is not configured in the production environment.');
}

/**
 * Resolves the API base URL for client-side components.
 * If running on localhost, defaults to 'http://localhost:5000/api'.
 * On live deployment (e.g. Vercel), uses '/api' so requests are handled by Next.js route handlers.
 */
export function getResolvedBackendUrl(): string {
  const envUrl = process.env.NEXT_PUBLIC_API_URL;
  if (typeof window !== 'undefined') {
    if (window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1') {
      // Never direct browser requests to the retired Render host or localhost
      if (
        envUrl &&
        envUrl.trim() !== '' &&
        !envUrl.includes('localhost') &&
        !envUrl.includes('127.0.0.1') &&
        !envUrl.includes('ats-d4tv.onrender.com')
      ) {
        return envUrl.trim().replace(/\/+$/, '');
      }
      return '/api';
    }
  }
  if (envUrl && envUrl.trim() !== '' && !envUrl.includes('localhost') && !envUrl.includes('127.0.0.1') && !envUrl.includes('ats-d4tv.onrender.com')) {
    return envUrl.trim().replace(/\/+$/, '');
  }
  return envUrl ? envUrl.trim().replace(/\/+$/, '') : 'http://localhost:5000/api';
}

