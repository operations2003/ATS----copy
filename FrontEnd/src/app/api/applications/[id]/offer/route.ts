import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export const dynamic = 'force-dynamic';

type ParamsCtx = { params: Promise<{ id: string }> | { id: string } };

export async function POST(req: NextRequest, context: ParamsCtx) {
  const { id } = await context.params;
  return proxyBackendJson(req, `/applications/${encodeURIComponent(id)}/offer`);
}

export async function PUT(req: NextRequest, context: ParamsCtx) {
  const { id } = await context.params;
  return proxyBackendJson(req, `/applications/${encodeURIComponent(id)}/offer`);
}

export async function PATCH(req: NextRequest, context: ParamsCtx) {
  const { id } = await context.params;
  return proxyBackendJson(req, `/applications/${encodeURIComponent(id)}/offer`);
}
