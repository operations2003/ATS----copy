import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';

export const dynamic = 'force-dynamic';

async function handleDecisionProxy(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; candidateId: string }> }
) {
  try {
    const { id, candidateId } = await params;
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');
    const body = await req.json().catch(() => ({}));

    try {
      const res = await fetch(
        `${backendUrl}/jobs/${encodeURIComponent(id)}/candidates/${encodeURIComponent(candidateId)}/decision`,
        {
          method: req.method,
          headers: {
            'Content-Type': 'application/json',
            ...(authHeader ? { Authorization: authHeader } : {}),
          },
          body: JSON.stringify(body),
          cache: 'no-store',
        }
      );
      const data = await res.json().catch(() => null);
      if (res.ok && data) {
        return NextResponse.json(data, { status: res.status });
      }
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        return NextResponse.json(data || { error: `HTTP ${res.status}` }, { status: res.status });
      }
    } catch {}

    const raw = String(body?.decision || '').toUpperCase().trim();
    const standardDecision =
      raw === 'SUBMIT' || raw === 'ACCEPT'
        ? 'SUBMIT'
        : raw === 'REJECT' || raw === 'DO NOT SUBMIT'
        ? 'REJECT'
        : 'REVIEW';

    return NextResponse.json({
      success: true,
      candidateId,
      decision: standardDecision,
      fallback: true,
    });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err?.message || 'Decision update failed' }, { status: 500 });
  }
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string; candidateId: string }> }
) {
  return handleDecisionProxy(req, context);
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string; candidateId: string }> }
) {
  return handleDecisionProxy(req, context);
}
