import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';
import {
  deleteCandidateDetailMemory,
  findCandidateDetailMemory,
  upsertCandidateDetailMemory,
} from '@/lib/candidateDetailsStore';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ candidateId: string }> }
) {
  const { candidateId } = await params;
  const backendUrl = getBackendBaseUrl();
  const authHeader = req.headers.get('authorization');
  const search = req.nextUrl.search || '';
  const jobId = req.nextUrl.searchParams.get('jobId') || undefined;

  try {
    const res = await fetch(
      `${backendUrl}/candidates/${encodeURIComponent(candidateId)}/submission-details${search}`,
      {
        headers: authHeader ? { Authorization: authHeader } : {},
        cache: 'no-store',
      }
    );
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data?.detail) {
        upsertCandidateDetailMemory(data.detail);
      }
      return NextResponse.json(data || { success: true, detail: null });
    }
  } catch {}

  const mem = findCandidateDetailMemory(candidateId, jobId);
  return NextResponse.json({ success: true, detail: mem, fallback: true });
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ candidateId: string }> }
) {
  const { candidateId } = await params;
  const backendUrl = getBackendBaseUrl();
  const authHeader = req.headers.get('authorization');
  const body = await req.json();

  try {
    const res = await fetch(
      `${backendUrl}/candidates/${encodeURIComponent(candidateId)}/submission-details`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authHeader ? { Authorization: authHeader } : {}),
        },
        body: JSON.stringify({ ...body, candidateId }),
      }
    );
    const data = await res.json().catch(() => null);
    if (res.ok && data) {
      const saved = upsertCandidateDetailMemory(data.detail || { ...body, candidateId });
      return NextResponse.json({ success: true, detail: saved }, { status: res.status });
    }
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      return NextResponse.json(data || { error: `HTTP ${res.status}` }, { status: res.status });
    }
  } catch {}

  const saved = upsertCandidateDetailMemory({ ...body, candidateId });
  return NextResponse.json({ success: true, detail: saved, fallback: true });
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ candidateId: string }> }
) {
  const { candidateId } = await params;
  const backendUrl = getBackendBaseUrl();
  const authHeader = req.headers.get('authorization');

  try {
    const res = await fetch(
      `${backendUrl}/candidates/submission-details/${encodeURIComponent(candidateId)}`,
      {
        method: 'DELETE',
        headers: authHeader ? { Authorization: authHeader } : {},
      }
    );
    if (res.ok) {
      deleteCandidateDetailMemory(candidateId);
      const data = await res.json().catch(() => ({ success: true }));
      return NextResponse.json(data);
    }
  } catch {}

  deleteCandidateDetailMemory(candidateId);
  return NextResponse.json({ success: true, message: 'Candidate detail removed', fallback: true });
}
