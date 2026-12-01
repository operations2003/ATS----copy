import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';
import { getClientPortalsMemory, replaceClientPortalsMemory, saveOrUpdatePortalMemory } from '@/lib/clientPortalStore';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');

    try {
      const res = await fetch(`${backendUrl}/client-portals`, {
        headers: authHeader ? { Authorization: authHeader } : {},
        cache: 'no-store'
      });

      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.clientPortals)) {
          const synced = replaceClientPortalsMemory(data.clientPortals);
          return NextResponse.json({ success: true, clientPortals: synced });
        }
      }
    } catch (backendErr) {
      console.warn('[Next.js /api/client-portals GET] Backend unreachable, using memory store:', backendErr);
    }

    return NextResponse.json({ success: true, clientPortals: getClientPortalsMemory(), fallback: true });
  } catch (err: any) {
    return NextResponse.json({ success: true, clientPortals: getClientPortalsMemory(), fallback: true });
  }
}

export async function POST(req: NextRequest) {
  try {
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');
    const body = await req.json();

    try {
      const res = await fetch(`${backendUrl}/client-portals`, {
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
        // Upstream routing/availability issue (e.g. 404/502/503 from fallback URL): use memory store fallback
        const saved = saveOrUpdatePortalMemory(body);
        return NextResponse.json({ success: true, clientPortal: saved, fallback: true });
      }
      const saved = saveOrUpdatePortalMemory(data?.clientPortal || body);
      return NextResponse.json({ success: true, clientPortal: saved }, { status: res.status });
    } catch (backendErr) {
      console.warn('[Next.js /api/client-portals POST] Backend unreachable, saving in memory:', backendErr);
      const saved = saveOrUpdatePortalMemory(body);
      return NextResponse.json({ success: true, clientPortal: saved, fallback: true });
    }
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
