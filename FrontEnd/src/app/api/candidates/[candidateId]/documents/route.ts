import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';

export const dynamic = 'force-dynamic';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ candidateId: string }> }
) {
  try {
    const { candidateId } = await context.params;
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');
    const fd = await req.formData();

    const backendRes = await fetch(
      `${backendUrl}/candidates/${encodeURIComponent(candidateId)}/documents`,
      {
        method: 'POST',
        headers: authHeader ? { Authorization: authHeader } : {},
        body: fd,
      }
    );

    const data = await backendRes.json().catch(() => ({}));
    return NextResponse.json(data, { status: backendRes.status });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || 'Failed to upload candidate document' },
      { status: 503 }
    );
  }
}
