import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';
import { proxyBackendJson } from '@/lib/proxyBackend';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ candidateId: string; fileId: string }> }
) {
  try {
    const { candidateId, fileId } = await context.params;
    const authToken = req.headers.get('authorization');
    const backendUrl = getBackendBaseUrl();
    const qs = req.nextUrl.search || '';

    const backendRes = await fetch(
      `${backendUrl}/candidates/submission-details/${encodeURIComponent(candidateId)}/files/${encodeURIComponent(fileId)}${qs}`,
      {
        headers: {
          ...(authToken ? { Authorization: authToken } : {}),
        },
        cache: 'no-store',
      }
    );

    if (!backendRes.ok) {
      const errData = await backendRes.json().catch(() => ({ error: `HTTP ${backendRes.status}` }));
      return NextResponse.json(errData, { status: backendRes.status });
    }

    const buf = await backendRes.arrayBuffer();
    const headers = new Headers();
    const contentType = backendRes.headers.get('content-type');
    const disposition = backendRes.headers.get('content-disposition');
    if (contentType) headers.set('Content-Type', contentType);
    if (disposition) headers.set('Content-Disposition', disposition);
    return new NextResponse(buf, { status: 200, headers });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message || 'Failed to load candidate file.' },
      { status: 503 }
    );
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ candidateId: string; fileId: string }> }
) {
  const { candidateId, fileId } = await context.params;
  return proxyBackendJson(
    req,
    `/candidates/submission-details/${encodeURIComponent(candidateId)}/files/${encodeURIComponent(fileId)}`
  );
}
