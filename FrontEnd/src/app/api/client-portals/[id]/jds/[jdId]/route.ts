import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';
import { deleteJdFromPortalMemory } from '@/lib/clientPortalStore';

export const dynamic = 'force-dynamic';

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; jdId: string }> }
) {
  try {
    const { id, jdId } = await params;
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');

    deleteJdFromPortalMemory(id, jdId);

    try {
      const res = await fetch(`${backendUrl}/client-portals/${encodeURIComponent(id)}/jds/${encodeURIComponent(jdId)}`, {
        method: 'DELETE',
        headers: authHeader ? { Authorization: authHeader } : {},
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        if (res.status === 401 || res.status === 403 || (res.status !== 404 && data?.error)) {
          return NextResponse.json(data || { error: `HTTP ${res.status}` }, { status: res.status });
        }
        return NextResponse.json({ success: true, fallback: true });
      }
      return NextResponse.json(data || { success: true }, { status: res.status });
    } catch {
      return NextResponse.json({ success: true, fallback: true });
    }
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
