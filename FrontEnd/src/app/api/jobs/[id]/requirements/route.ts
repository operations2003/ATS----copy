import { NextRequest, NextResponse } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';
import { getBackendBaseUrl } from '@/lib/backendUrl';
import { getClientPortalsMemory } from '@/lib/clientPortalStore';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const backendUrl = getBackendBaseUrl();
  const authHeader = req.headers.get('authorization');

  try {
    const res = await fetch(`${backendUrl}/jobs/${encodeURIComponent(id)}/requirements`, {
      headers: authHeader ? { Authorization: authHeader } : {},
      cache: 'no-store',
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data) {
      return NextResponse.json(data, { status: res.status });
    }
    if (res.status !== 404 && res.status < 500) {
      return NextResponse.json(data || { success: false, error: `HTTP ${res.status}`, requirements: [] }, { status: res.status });
    }
  } catch {}

  // Check Next.js in-memory client portals store only for portal-created JDs when backend is offline
  const portals = getClientPortalsMemory();
  for (const portal of portals) {
    const jd = (portal.jds || []).find((j: any) => j.id === id || j.jobId === id);
    if (jd) {
      const reqs = Array.isArray((jd as any).requirements) ? (jd as any).requirements : [];
      return NextResponse.json({
        success: true,
        requirements: reqs,
        data: reqs,
      });
    }
  }

  return NextResponse.json({ success: true, requirements: [], data: [] });
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  return proxyBackendJson(req, `/jobs/${encodeURIComponent(id)}/requirements`);
}
