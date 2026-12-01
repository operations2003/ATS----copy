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
    const res = await fetch(`${backendUrl}/jobs/${encodeURIComponent(id)}`, {
      headers: authHeader ? { Authorization: authHeader } : {},
      cache: 'no-store',
    });
    if (res.ok) {
      const data = await res.json();
      return NextResponse.json(data, { status: res.status });
    }
    if (res.status !== 404) {
      const errData = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      return NextResponse.json(errData, { status: res.status });
    }
  } catch {}

  // Check Next.js in-memory client portals fallback before returning 404
  const portals = getClientPortalsMemory();
  for (const portal of portals) {
    const jd = (portal.jds || []).find((j) => j.id === id || j.jobId === id);
    if (jd) {
      return NextResponse.json({
        job: {
          id: jd.jobId || jd.id,
          position: jd.title,
          title: jd.title,
          client: portal.clientName || jd.client || 'Client Organization',
          location: jd.location || 'Remote / Hybrid',
          work_mode: jd.workMode || jd.mode || 'Hybrid',
          salary: jd.salary || 'Competitive Market Rate',
          jd_text: jd.description || '',
          status: 'active',
          requirements: [],
          portalId: portal.id,
          source: 'client_portal',
        },
      });
    }
  }

  return NextResponse.json({ error: `Job with ID "${id}" not found.` }, { status: 404 });
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  return proxyBackendJson(req, `/jobs/${encodeURIComponent(id)}`);
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  return proxyBackendJson(req, `/jobs/${encodeURIComponent(id)}`);
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  return proxyBackendJson(req, `/jobs/${encodeURIComponent(id)}`);
}
