import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');
    const search = req.nextUrl.search || '';

    const res = await fetch(`${backendUrl}/jobs/${encodeURIComponent(id)}/document${search}`, {
      headers: authHeader ? { Authorization: authHeader } : {},
      cache: 'no-store',
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      return NextResponse.json(errData, { status: res.status });
    }

    const buf = await res.arrayBuffer();
    const headers = new Headers();
    headers.set('Content-Type', res.headers.get('content-type') || 'application/pdf');
    const disp = res.headers.get('content-disposition');
    if (disp) headers.set('Content-Disposition', disp);
    for (const h of ['x-jd-file-name', 'x-jd-mime-type', 'x-jd-file-size']) {
      const val = res.headers.get(h);
      if (val) headers.set(h, val);
    }
    headers.set('Access-Control-Expose-Headers', 'X-JD-File-Name, X-JD-Mime-Type, X-JD-File-Size, Content-Disposition');

    return new NextResponse(buf, { status: 200, headers });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || 'Failed to fetch JD document' },
      { status: 503 }
    );
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');
    const formData = await req.formData();

    const res = await fetch(`${backendUrl}/jobs/${encodeURIComponent(id)}/document`, {
      method: 'POST',
      headers: authHeader ? { Authorization: authHeader } : {},
      body: formData,
    });

    const data = await res.json().catch(() => null);
    if (!data) {
      return NextResponse.json(
        { success: false, error: `Backend returned HTTP ${res.status}` },
        { status: res.status }
      );
    }
    return NextResponse.json(data, { status: res.status });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || 'Failed to upload JD document' },
      { status: 503 }
    );
  }
}
