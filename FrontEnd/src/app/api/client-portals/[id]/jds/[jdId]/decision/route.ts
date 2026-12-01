import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';

export const dynamic = 'force-dynamic';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; jdId: string }> }
) {
  try {
    const { id, jdId } = await params;
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');
    const body = await req.json();

    const res = await fetch(`${backendUrl}/client-portals/${encodeURIComponent(id)}/jds/${encodeURIComponent(jdId)}/decision`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authHeader ? { Authorization: authHeader } : {}),
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    return NextResponse.json(data, { status: res.status });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
