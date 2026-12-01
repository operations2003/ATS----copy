import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';
import { updateJdCandidateDecisionMemory } from '@/lib/clientPortalStore';

export const dynamic = 'force-dynamic';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; jdId: string }> }
) {
  try {
    const { id, jdId } = await params;
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');
    const body = await req.json();

    try {
      const res = await fetch(`${backendUrl}/client-portals/${encodeURIComponent(id)}/jds/${encodeURIComponent(jdId)}/decision`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authHeader ? { Authorization: authHeader } : {}),
        },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data) {
        return NextResponse.json(data, { status: res.status });
      }
      if (res.status === 400 || res.status === 401 || res.status === 403 || (res.status !== 404 && data?.error)) {
        return NextResponse.json(data || { error: `HTTP ${res.status}` }, { status: res.status });
      }
    } catch {}

    const updated = updateJdCandidateDecisionMemory(jdId, body.candidateId, body);
    return NextResponse.json({ success: true, activity: updated, fallback: true });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
