import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';
import {
  getCandidateDetailsMemory,
  replaceCandidateDetailsMemory,
  upsertCandidateDetailMemory,
} from '@/lib/candidateDetailsStore';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const backendUrl = getBackendBaseUrl();
  const authHeader = req.headers.get('authorization');
  const search = req.nextUrl.search || '';

  try {
    const res = await fetch(`${backendUrl}/candidates/submission-details${search}`, {
      headers: authHeader ? { Authorization: authHeader } : {},
      cache: 'no-store',
    });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data && Array.isArray(data.details)) {
        const synced = replaceCandidateDetailsMemory(data.details);
        return NextResponse.json({ success: true, count: synced.length, details: synced });
      }
    }
  } catch (err) {
    console.warn('[Next.js /api/candidate-details GET] Backend unreachable, using memory store:', err);
  }

  const mem = getCandidateDetailsMemory();
  return NextResponse.json({ success: true, count: mem.length, details: mem, fallback: true });
}

export async function POST(req: NextRequest) {
  try {
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');
    const body = await req.json();

    try {
      const res = await fetch(`${backendUrl}/candidates/submission-details`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authHeader ? { Authorization: authHeader } : {}),
        },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data) {
        const saved = upsertCandidateDetailMemory(data.detail || body);
        return NextResponse.json({ success: true, detail: saved }, { status: res.status });
      }
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        return NextResponse.json(data || { error: `HTTP ${res.status}` }, { status: res.status });
      }
    } catch (err) {
      console.warn('[Next.js /api/candidate-details POST] Backend unreachable, saving in memory:', err);
    }

    const saved = upsertCandidateDetailMemory(body);
    return NextResponse.json({ success: true, detail: saved, fallback: true });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err?.message || 'Invalid request payload' }, { status: 400 });
  }
}
