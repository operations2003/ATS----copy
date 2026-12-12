import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  try {
    const authToken = req.headers.get('authorization');
    const contentType = req.headers.get('content-type') || '';
    const backendUrl = getBackendBaseUrl();
    const qs = req.nextUrl.search || '';
    const publicFallback = (process.env.NEXT_PUBLIC_API_URL || '').trim().replace(/\/+$/, '');
    const normalizedFallback = publicFallback
      ? publicFallback.endsWith('/api')
        ? publicFallback
        : `${publicFallback}/api`
      : '';

    const isMultipart = contentType.includes('multipart/form-data');
    const cachedFormData = isMultipart ? await req.formData() : null;
    const cachedJsonText = !isMultipart ? await req.text() : null;

    const forwardTo = async (base: string): Promise<Response> => {
      if (isMultipart && cachedFormData) {
        return fetch(`${base}/candidates/import-excel${qs}`, {
          method: 'POST',
          headers: {
            ...(authToken ? { Authorization: authToken } : {}),
          },
          body: cachedFormData,
        });
      }
      return fetch(`${base}/candidates/import-excel${qs}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: authToken } : {}),
        },
        body: cachedJsonText || '{}',
      });
    };

    let backendRes = await forwardTo(backendUrl);
    if (backendRes.status === 404 && normalizedFallback && normalizedFallback !== backendUrl) {
      backendRes = await forwardTo(normalizedFallback);
    }

    const data = await backendRes.json().catch(() => ({}));
    return NextResponse.json(data, { status: backendRes.status });
  } catch (err: any) {
    console.error('[Next.js /api/candidates/import-excel POST Error]:', err);
    return NextResponse.json(
      { success: false, error: err?.message || 'Failed to import Excel candidates' },
      { status: 500 }
    );
  }
}
