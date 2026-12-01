import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';
import { addJdsToPortalMemory, findPortalMemory } from '@/lib/clientPortalStore';

export const dynamic = 'force-dynamic';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');
    const body = await req.json();

    try {
      const res = await fetch(`${backendUrl}/client-portals/${id}/jds`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authHeader ? { Authorization: authHeader } : {})
        },
        body: JSON.stringify(body)
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        if (res.status === 400 || res.status === 401 || res.status === 403 || data?.error) {
          return NextResponse.json(data || { error: `Backend returned HTTP ${res.status}` }, { status: res.status });
        }
        const incomingJds = (Array.isArray(body.jds) ? body.jds : (body.jd ? [body.jd] : [])).map((j: any) => {
          const jdId = j?.id || `jd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
          return {
            ...j,
            id: jdId,
            jobId: j?.jobId || jdId,
          };
        });
        const updatedPortal = addJdsToPortalMemory(id, incomingJds);
        return NextResponse.json({ success: true, jds: updatedPortal?.jds || incomingJds, clientPortal: updatedPortal, fallback: true });
      }
      const incoming = data?.jds || (Array.isArray(body.jds) ? body.jds : (body.jd ? [body.jd] : []));
      addJdsToPortalMemory(id, incoming);
      return NextResponse.json(data, { status: res.status });
    } catch {
      const incomingJds = (Array.isArray(body.jds) ? body.jds : (body.jd ? [body.jd] : [])).map((j: any) => {
        const jdId = j?.id || `jd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        return {
          ...j,
          id: jdId,
          jobId: j?.jobId || jdId,
        };
      });
      const updatedPortal = addJdsToPortalMemory(id, incomingJds);
      return NextResponse.json({ success: true, jds: updatedPortal?.jds || incomingJds, clientPortal: updatedPortal, fallback: true });
    }
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');

    try {
      const res = await fetch(`${backendUrl}/client-portals/${id}/jds`, {
        headers: authHeader ? { Authorization: authHeader } : {},
        cache: 'no-store'
      });
      if (res.ok) {
        const data = await res.json();
        return NextResponse.json(data);
      }
    } catch {}

    const portal = findPortalMemory(id);
    return NextResponse.json({ success: true, jds: portal?.jds || [], fallback: true });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
