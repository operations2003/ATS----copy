import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';

export const dynamic = 'force-dynamic';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: jobId } = await params;
    const formData = await req.formData();
    const authToken = req.headers.get('authorization');
    const idempotencyKey = req.headers.get('x-idempotency-key');
    const backendUrl = getBackendBaseUrl();

    const backendRes = await fetch(`${backendUrl}/jobs/${encodeURIComponent(jobId)}/candidates/upload`, {
      method: 'POST',
      headers: {
        ...(authToken ? { Authorization: authToken } : {}),
        ...(idempotencyKey ? { 'X-Idempotency-Key': idempotencyKey } : {}),
      },
      body: formData,
    });

    const data = await backendRes.json().catch(() => null);
    if (!data) {
      return NextResponse.json(
        { success: false, error: `Backend returned HTTP ${backendRes.status}` },
        { status: backendRes.status }
      );
    }
    return NextResponse.json(data, { status: backendRes.status });
  } catch (err: any) {
    console.error('[Next.js /api/jobs/[id]/candidates/upload POST Error]:', err);
    return NextResponse.json(
      { success: false, error: err?.message || 'Backend upload service unavailable.' },
      { status: 503 }
    );
  }
}
