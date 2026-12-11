import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  try {
    const formData = await req.formData();
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');

    const response = await fetch(`${backendUrl}/migration/upload`, {
      method: 'POST',
      headers: {
        ...(authHeader ? { Authorization: authHeader } : {}),
      },
      body: formData,
    });

    const data = await response.json().catch(() => ({ error: 'Invalid response from backend' }));
    return NextResponse.json(data, { status: response.status });
  } catch (error: any) {
    return NextResponse.json(
      { error: 'Migration upload proxy error: ' + (error?.message || String(error)) },
      { status: 500 }
    );
  }
}
