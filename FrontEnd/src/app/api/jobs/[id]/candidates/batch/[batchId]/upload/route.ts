import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';

export const dynamic = 'force-dynamic';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; batchId: string }> }
) {
  try {
    const { id: jobId, batchId } = await params;
    const formData = await req.formData();
    const authToken = req.headers.get('authorization');
    const idempotencyKey = req.headers.get('x-idempotency-key');
    const backendUrl = getBackendBaseUrl();

    const backendRes = await fetch(
      `${backendUrl}/jobs/${encodeURIComponent(jobId)}/candidates/batch/${encodeURIComponent(batchId)}/upload`,
      {
        method: 'POST',
        headers: {
          ...(authToken ? { Authorization: authToken } : {}),
          ...(idempotencyKey ? { 'X-Idempotency-Key': idempotencyKey } : {}),
        },
        body: formData,
      }
    );

    const data = await backendRes.json().catch(() => ({}));
    return NextResponse.json(data, { status: backendRes.status });
  } catch (err: any) {
    console.error('[Next.js Batch API] Upload error:', err);
    return NextResponse.json(
      { success: false, error: err?.message || 'Failed to upload files to batch' },
      { status: 503 }
    );
  }
}
