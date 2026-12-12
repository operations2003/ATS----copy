import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  try {
    const authToken = req.headers.get('authorization');
    const backendUrl = getBackendBaseUrl();
    const backendRes = await fetch(`${backendUrl}/candidates/import-excel/template`, {
      method: 'GET',
      headers: {
        ...(authToken ? { Authorization: authToken } : {}),
      },
    });

    if (!backendRes.ok) {
      const errData = await backendRes.json().catch(() => ({}));
      return NextResponse.json(errData, { status: backendRes.status });
    }

    const arrayBuf = await backendRes.arrayBuffer();
    return new NextResponse(arrayBuf, {
      status: 200,
      headers: {
        'Content-Type':
          backendRes.headers.get('content-type') ||
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition':
          backendRes.headers.get('content-disposition') ||
          'attachment; filename="candidate_import_template.xlsx"',
      },
    });
  } catch (err: any) {
    console.error('[Next.js /api/candidates/import-excel/template GET Error]:', err);
    return NextResponse.json(
      { success: false, error: err?.message || 'Failed to download import template' },
      { status: 500 }
    );
  }
}
