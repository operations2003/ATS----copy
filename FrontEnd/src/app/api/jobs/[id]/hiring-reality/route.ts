import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  return proxyBackendJson(req, `/jobs/${encodeURIComponent(id)}/hiring-reality`);
}
