import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export const dynamic = 'force-dynamic';

type ParamsCtx = { params: Promise<{ path: string[] }> | { path: string[] } };

async function forward(req: NextRequest, context: ParamsCtx) {
  const resolved = await context.params;
  const subPath = (resolved.path || []).map(encodeURIComponent).join('/');
  return proxyBackendJson(req, `/pipeline/${subPath}`);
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
