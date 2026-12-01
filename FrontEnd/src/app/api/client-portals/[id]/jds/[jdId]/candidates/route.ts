import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';
import { getJdCandidatesMemory } from '@/lib/clientPortalStore';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; jdId: string }> }
) {
  try {
    const { id, jdId } = await params;
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');

    try {
      const res = await fetch(`${backendUrl}/client-portals/${encodeURIComponent(id)}/jds/${encodeURIComponent(jdId)}/candidates`, {
        headers: authHeader ? { Authorization: authHeader } : {},
        cache: 'no-store',
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data) {
        return NextResponse.json(data, { status: res.status });
      }
      if (res.status === 401 || res.status === 403) {
        return NextResponse.json(data || { error: `HTTP ${res.status}` }, { status: res.status });
      }
    } catch {}

    const list = getJdCandidatesMemory(jdId);
    return NextResponse.json({
      success: true,
      jobId: jdId,
      candidates: list,
      stats: { total: list.length, pendingReview: list.length, sentForInterview: 0, notSent: 0, selected: 0, rejected: 0 },
      fallback: true,
    });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
