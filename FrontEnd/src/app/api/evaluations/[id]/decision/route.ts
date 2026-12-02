import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  return proxyBackendJson(req, `/evaluations/${encodeURIComponent(id)}/decision`);
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  return proxyBackendJson(req, `/evaluations/${encodeURIComponent(id)}/decision`);
}
