import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';

export const dynamic = 'force-dynamic';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  try {
    const { token } = await params;
    const backendUrl = getBackendBaseUrl();
    const formData = await req.formData();

    const name = String(formData.get('name') || '').trim();
    const email = String(formData.get('email') || '').trim().toLowerCase();

    if (!name) {
      return NextResponse.json({ success: false, error: 'Full name is required.' }, { status: 400 });
    }
    if (!email || !email.includes('@')) {
      return NextResponse.json({ success: false, error: 'A valid email address is required.' }, { status: 400 });
    }

    const res = await fetch(`${backendUrl}/public/jobs/${encodeURIComponent(token)}/apply`, {
      method: 'POST',
      body: formData,
    });

    const data = await res.json().catch(() => ({}));
    return NextResponse.json(data, { status: res.status });
  } catch (err: any) {
    console.error('[Next.js Apply Proxy Error]:', err);
    return NextResponse.json(
      { success: false, error: err?.message || 'Application service unavailable. Please try again.' },
      { status: 503 }
    );
  }
}
