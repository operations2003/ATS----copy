import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; candidateId: string }> }
) {
  try {
    const { id: jobId, candidateId } = await params;
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');

    const res = await fetch(
      `${backendUrl}/jobs/${encodeURIComponent(jobId)}/candidates/${encodeURIComponent(candidateId)}/cv`,
      {
        headers: authHeader ? { Authorization: authHeader } : {},
        cache: 'no-store',
      }
    );

    if (!res.ok) {
      const errData = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      return NextResponse.json(errData, { status: res.status });
    }

    const buf = await res.arrayBuffer();
    const headers = new Headers();
    headers.set('Content-Type', res.headers.get('content-type') || 'application/octet-stream');
    const disp = res.headers.get('content-disposition');
    if (disp) headers.set('Content-Disposition', disp);
    const fname = res.headers.get('x-candidate-file-name');
    if (fname) headers.set('X-Candidate-File-Name', fname);
    headers.set('Access-Control-Expose-Headers', 'Content-Disposition, X-Candidate-File-Name');

    return new NextResponse(buf, { status: 200, headers });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || 'Failed to download candidate CV' },
      { status: 503 }
    );
  }
}
