import { NextRequest, NextResponse } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';
import { getBackendBaseUrl } from '@/lib/backendUrl';

export const dynamic = 'force-dynamic';

type ParamsCtx = { params: Promise<{ path: string[] }> | { path: string[] } };

async function forward(req: NextRequest, context: ParamsCtx) {
  const resolved = await context.params;
  const parts = resolved.path || [];
  const subPath = parts.map(encodeURIComponent).join('/');

  const isDownload =
    parts[0] === 'template' ||
    parts[parts.length - 1] === 'backup' ||
    (parts.length >= 2 && parts[parts.length - 2] === 'report' && parts[parts.length - 1] === 'export');

  if (req.method === 'GET' && isDownload) {
    try {
      const backendUrl = getBackendBaseUrl();
      const authHeader = req.headers.get('authorization');
      const search = req.nextUrl.search || '';
      const upstream = await fetch(`${backendUrl}/migration/${subPath}${search}`, {
        method: 'GET',
        headers: {
          ...(authHeader ? { Authorization: authHeader } : {}),
        },
        cache: 'no-store',
      });

      if (!upstream.ok) {
        const err = await upstream.json().catch(() => ({ error: `HTTP ${upstream.status}` }));
        return NextResponse.json(err, { status: upstream.status });
      }

      const buf = await upstream.arrayBuffer();
      const headers = new Headers();
      const ct = upstream.headers.get('content-type');
      const cd = upstream.headers.get('content-disposition');
      if (ct) headers.set('Content-Type', ct);
      if (cd) headers.set('Content-Disposition', cd);
      return new NextResponse(buf, { status: upstream.status, headers });
    } catch (err: any) {
      return NextResponse.json(
        { error: err?.message || 'Failed to proxy migration download' },
        { status: 503 }
      );
    }
  }

  return proxyBackendJson(req, `/migration/${subPath}`);
}

export async function GET(req: NextRequest, context: ParamsCtx) {
  return forward(req, context);
}

export async function POST(req: NextRequest, context: ParamsCtx) {
  return forward(req, context);
}

export async function PUT(req: NextRequest, context: ParamsCtx) {
  return forward(req, context);
}

export async function PATCH(req: NextRequest, context: ParamsCtx) {
  return forward(req, context);
}

export async function DELETE(req: NextRequest, context: ParamsCtx) {
  return forward(req, context);
}
