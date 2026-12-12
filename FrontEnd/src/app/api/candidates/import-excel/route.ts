import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  try {
    const authToken = req.headers.get('authorization');
    const contentType = req.headers.get('content-type') || '';
    const backendUrl = getBackendBaseUrl();
    const qs = req.nextUrl.search || '';

    let backendRes: Response;
    if (contentType.includes('multipart/form-data')) {
      const formData = await req.formData();
      backendRes = await fetch(`${backendUrl}/candidates/import-excel${qs}`, {
        method: 'POST',
        headers: {
          ...(authToken ? { Authorization: authToken } : {}),
        },
        body: formData,
      });
    } else {
      const jsonBody = await req.text();
      backendRes = await fetch(`${backendUrl}/candidates/import-excel${qs}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: authToken } : {}),
        },
        body: jsonBody,
      });
    }

    const data = await backendRes.json().catch(() => ({}));
    return NextResponse.json(data, { status: backendRes.status });
  } catch (err: any) {
    console.error('[Next.js /api/candidates/import-excel POST Error]:', err);
    return NextResponse.json(
      { success: false, error: err?.message || 'Failed to import Excel candidates' },
      { status: 500 }
    );
  }
}
