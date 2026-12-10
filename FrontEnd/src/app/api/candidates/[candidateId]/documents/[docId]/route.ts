import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';
import { proxyBackendJson } from '@/lib/proxyBackend';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ candidateId: string; docId: string }> }
) {
  try {
    const { candidateId, docId } = await context.params;
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');
    const search = req.nextUrl.search || '';
    const res = await fetch(
      `${backendUrl}/candidates/${encodeURIComponent(candidateId)}/documents/${encodeURIComponent(docId)}${search}`,
      { headers: authHeader ? { Authorization: authHeader } : {}, cache: 'no-store' }
    );
    if (!res.ok) {
      const errData = await res.json().catch(() => ({ error: 'Document not found' }));
      return NextResponse.json(errData, { status: res.status });
    }
    const buf = await res.arrayBuffer();
    const headers = new Headers();
    headers.set('Content-Type', res.headers.get('content-type') || 'application/octet-stream');
    const disp = res.headers.get('content-disposition');
    if (disp) headers.set('Content-Disposition', disp);
    return new NextResponse(buf, { status: 200, headers });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err?.message || 'Failed to fetch document' }, { status: 503 });
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ candidateId: string; docId: string }> }
) {
  const { candidateId, docId } = await context.params;
  return proxyBackendJson(req, `/candidates/${encodeURIComponent(candidateId)}/documents/${encodeURIComponent(docId)}`);
}
