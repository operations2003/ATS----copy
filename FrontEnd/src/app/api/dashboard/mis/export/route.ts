import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');
    const search = req.nextUrl.search || '';
    const upstream = await fetch(`${backendUrl}/dashboard/mis/export${search}`, {
      headers: {
        ...(authHeader ? { Authorization: authHeader } : {}),
      },
      cache: 'no-store',
    });

    if (!upstream.ok) {
      const err = await upstream.json().catch(() => ({ error: `HTTP ${upstream.status}` }));
      return NextResponse.json(err, { status: upstream.status });
    }

    const contentType = upstream.headers.get('content-type') || 'text/csv; charset=utf-8';
    const text = await upstream.text();
    const headers = new Headers();
    headers.set('Content-Type', contentType);
    const disp = upstream.headers.get('content-disposition');
    if (disp) headers.set('Content-Disposition', disp);
    const misName = upstream.headers.get('x-mis-file-name');
    if (misName) headers.set('X-MIS-File-Name', misName);

    return new NextResponse(text, { status: upstream.status, headers });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'Failed to export MIS report' },
      { status: 503 }
    );
  }
}
