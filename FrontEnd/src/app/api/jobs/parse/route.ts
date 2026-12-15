import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  try {
    const contentType = req.headers.get('content-type') || '';
    const authToken = req.headers.get('authorization');
    const backendUrl = getBackendBaseUrl();

    let backendRes: Response;
    if (contentType.includes('multipart/form-data')) {
      const formData = await req.formData();
      backendRes = await fetch(`${backendUrl}/jobs/parse`, {
        method: 'POST',
        headers: {
          ...(authToken ? { Authorization: authToken } : {}),
        },
        body: formData,
      });
    } else {
      const rawBody = await req.text();
      backendRes = await fetch(`${backendUrl}/jobs/parse`, {
        method: 'POST',
        headers: {
          'Content-Type': contentType || 'application/json',
          ...(authToken ? { Authorization: authToken } : {}),
        },
        body: rawBody,
      });
    }

    const data = await backendRes.json().catch(() => null);
    if (!data) {
      return NextResponse.json(
        { success: false, error: `Backend returned HTTP ${backendRes.status}` },
        { status: backendRes.status }
      );
    }
    return NextResponse.json(data, { status: backendRes.status });
  } catch (err: any) {
    console.error('[Next.js /api/jobs/parse POST Error]:', err);
    return NextResponse.json(
      { success: false, error: 'Backend JD parser unavailable. Please retry shortly.' },
      { status: 503 }
    );
  }
}
