import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  try {
    const formData = await req.formData();
    const authToken = req.headers.get('authorization');
    const backendUrl = getBackendBaseUrl();

    try {
      const backendRes = await fetch(`${backendUrl}/candidates/upload`, {
        method: 'POST',
        headers: {
          ...(authToken ? { Authorization: authToken } : {}),
        },
        body: formData,
      });

      const data = await backendRes.json().catch(() => ({}));
      return NextResponse.json(data, { status: backendRes.status });
    } catch (backendErr: any) {
      console.error('[Next.js Candidate Pool Upload] Backend proxy error:', backendErr.message);
      return NextResponse.json({
        success: false,
        error: `ATS Backend is unreachable (${backendErr.message}). Verify backend server is running and BACKEND_API_URL is reachable.`,
      }, { status: 503 });
    }
  } catch (err: any) {
    console.error('[Next.js Candidate Pool Upload] Endpoint error:', err);
    return NextResponse.json({
      success: false,
      error: err.message || 'Failed to process candidate upload'
    }, { status: 500 });
  }
}
