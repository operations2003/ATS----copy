import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';

export const dynamic = 'force-dynamic';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ candidateId: string }> }
) {
  try {
    const { candidateId } = await context.params;
    const formData = await req.formData();
    const authToken = req.headers.get('authorization');
    const backendUrl = getBackendBaseUrl();

    const backendRes = await fetch(
      `${backendUrl}/candidates/submission-details/${encodeURIComponent(candidateId)}/files`,
      {
        method: 'POST',
        headers: {
          ...(authToken ? { Authorization: authToken } : {}),
        },
        body: formData,
      }
    );

    const data = await backendRes.json().catch(() => null);
    if (!data) {
      return NextResponse.json(
        { success: false, error: `Backend returned HTTP ${backendRes.status}` },
        { status: backendRes.status }
      );
    }
    return NextResponse.json(data, { status: backendRes.status });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || 'Failed to upload candidate files.' },
      { status: 503 }
    );
  }
}
