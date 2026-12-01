import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';

/**
 * Proxies an App Router request cleanly to the backend Express/PostgreSQL service,
 * preserving Authorization headers, query parameters, and HTTP status codes.
 */
export async function proxyBackendJson(
  req: NextRequest,
  backendPath: string
): Promise<NextResponse> {
  try {
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');
    const search = req.nextUrl.search || '';
    const targetUrl = `${backendUrl}${backendPath}${search}`;

    const init: RequestInit = {
      method: req.method,
      headers: {
        ...(authHeader ? { Authorization: authHeader } : {}),
      },
      cache: 'no-store',
    };

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const contentType = req.headers.get('content-type') || 'application/json';
      (init.headers as Record<string, string>)['Content-Type'] = contentType;
      const rawBody = await req.text();
      if (rawBody) init.body = rawBody;
    }

    const backendRes = await fetch(targetUrl, init);
    const data = await backendRes.json().catch(() => null);
    if (!data) {
      return NextResponse.json(
        { success: false, error: `Backend returned HTTP ${backendRes.status}` },
        { status: backendRes.status }
      );
    }
    return NextResponse.json(data, { status: backendRes.status });
  } catch (err: any) {
    console.error(`[Next.js Proxy ${backendPath}] Error:`, err?.message || err);
    return NextResponse.json(
      { success: false, error: 'Backend API unavailable. Please ensure the backend server is running.' },
      { status: 503 }
    );
  }
}
