import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ token: string; candidateId: string }> }
) {
  try {
    const { token, candidateId } = await params;
    const backendUrl = getBackendBaseUrl();
    const search = req.nextUrl.search || '';

    const res = await fetch(
      `${backendUrl}/public/client-shares/${encodeURIComponent(token)}/candidates/${encodeURIComponent(candidateId)}/cv${search}`,
      { cache: 'no-store' }
    );

    if (!res.ok) {
      const errText = await res.text();
      return new NextResponse(errText, { status: res.status });
    }

    const contentType = res.headers.get('content-type') || 'application/octet-stream';
    const contentDisposition =
      res.headers.get('content-disposition') || 'attachment; filename="Candidate_CV.pdf"';

    const arrayBuffer = await res.arrayBuffer();

    return new NextResponse(arrayBuffer, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        'Content-Disposition': contentDisposition,
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error: any) {
    return NextResponse.json(
      { success: false, error: error?.message || 'Failed to download candidate CV' },
      { status: 503 }
    );
  }
}
