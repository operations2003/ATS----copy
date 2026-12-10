import { getResolvedBackendUrl } from '@/lib/backendUrl';

function resolveAuthToken(explicitToken?: string | null): string | null {
  if (explicitToken && explicitToken.trim()) return explicitToken.trim();
  if (typeof window !== 'undefined') {
    return localStorage.getItem('tasknera_token');
  }
  return null;
}

function parseDownloadFilename(res: Response, fallbackName?: string | null): string {
  const disp = res.headers.get('content-disposition') || '';
  const utfMatch = disp.match(/filename\*=UTF-8''([^;\n]+)/i);
  if (utfMatch?.[1]) {
    try {
      return decodeURIComponent(utfMatch[1].trim());
    } catch {
      return utfMatch[1].trim();
    }
  }
  const plainMatch = disp.match(/filename="([^"]+)"/i) || disp.match(/filename=([^;\n]+)/i);
  if (plainMatch?.[1]) {
    return plainMatch[1].trim().replace(/^"|"$/g, '');
  }
  const headerName = res.headers.get('x-jd-file-name');
  if (headerName && headerName.trim()) {
    return headerName.trim();
  }
  if (fallbackName && /\.(pdf|docx?|txt)$/i.test(fallbackName.trim())) {
    return fallbackName.trim();
  }
  const mime = (res.headers.get('content-type') || '').toLowerCase();
  const ext = mime.includes('wordprocessingml')
    ? '.docx'
    : mime.includes('msword')
    ? '.doc'
    : mime.includes('text/plain')
    ? '.txt'
    : '.pdf';
  const base = (fallbackName || 'Job_Description')
    .replace(/[^\w\s.-]+/g, ' ')
    .trim()
    .replace(/\s+/g, '_');
  return `${base || 'Job_Description'}${ext}`;
}

export class MissingOriginalJdError extends Error {
  readonly status: number;
  constructor(message: string, status = 404) {
    super(message);
    this.name = 'MissingOriginalJdError';
    this.status = status;
  }
}

/**
 * Downloads the exact original binary JD document uploaded for a job or portal JD ID.
 * Never fabricates or synthesizes plain-text/PDF replacements when missing.
 */
export async function downloadOriginalJd(
  jobOrJdId: string,
  options?: { fallbackFileName?: string | null; token?: string | null }
): Promise<{ fileName: string; mimeType: string; size: number }> {
  const activeToken = resolveAuthToken(options?.token);
  const headers: HeadersInit = activeToken ? { Authorization: `Bearer ${activeToken}` } : {};
  const encodedId = encodeURIComponent(jobOrJdId);
  const primaryBase = getResolvedBackendUrl();

  let res = await fetch(`${primaryBase}/jobs/${encodedId}/document?download=1`, {
    headers,
    cache: 'no-store',
  }).catch(() => null);

  const isRoutingMiss =
    !res ||
    (primaryBase !== '/api' &&
      (res.status >= 502 ||
        (res.status === 404 && !(res.headers.get('content-type') || '').toLowerCase().includes('application/json'))));
  if (isRoutingMiss) {
    const fallbackRes = await fetch(`/api/jobs/${encodedId}/document?download=1`, {
      headers,
      cache: 'no-store',
    }).catch(() => null);
    if (fallbackRes) res = fallbackRes;
  }

  if (!res) {
    throw new Error('Unable to reach the server to download the original JD file.');
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (!res.ok || contentType.includes('application/json')) {
    const errBody = await res.json().catch(() => ({}));
    const msg =
      errBody?.error ||
      errBody?.message ||
      'Original uploaded JD file is not available for this job yet.';
    if (res.status === 404) {
      throw new MissingOriginalJdError(msg, 404);
    }
    throw new Error(msg);
  }

  const blob = await res.blob();
  if (!blob || blob.size === 0) {
    throw new MissingOriginalJdError('Original uploaded JD file is empty or missing.', 404);
  }

  const fileName = parseDownloadFilename(res, options?.fallbackFileName);
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);

  return {
    fileName,
    mimeType: res.headers.get('x-jd-mime-type') || blob.type || 'application/octet-stream',
    size: blob.size,
  };
}

/**
 * Uploads/attaches the original JD file binary to an existing job or portal JD.
 */
export async function uploadOriginalJd(
  jobOrJdId: string,
  file: File,
  token?: string | null
): Promise<{ fileName: string; mimeType: string; fileSize: number }> {
  const activeToken = resolveAuthToken(token);
  const headers: HeadersInit = activeToken ? { Authorization: `Bearer ${activeToken}` } : {};
  const encodedId = encodeURIComponent(jobOrJdId);
  const primaryBase = getResolvedBackendUrl();

  const buildForm = () => {
    const fd = new FormData();
    fd.append('file', file);
    return fd;
  };

  let res = await fetch(`${primaryBase}/jobs/${encodedId}/document`, {
    method: 'POST',
    headers,
    body: buildForm(),
  }).catch(() => null);

  if (!res || (primaryBase !== '/api' && (res.status === 404 || res.status >= 502))) {
    const fallbackRes = await fetch(`/api/jobs/${encodedId}/document`, {
      method: 'POST',
      headers,
      body: buildForm(),
    }).catch(() => null);
    if (fallbackRes) res = fallbackRes;
  }

  if (!res) {
    throw new Error('Network error while uploading the original JD file.');
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || `Failed to upload original JD (HTTP ${res.status})`);
  }

  return {
    fileName: data?.fileName || file.name,
    mimeType: data?.mimeType || file.type || 'application/octet-stream',
    fileSize: data?.fileSize || file.size,
  };
}
