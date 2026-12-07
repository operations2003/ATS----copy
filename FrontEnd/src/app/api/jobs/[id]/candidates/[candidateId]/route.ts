import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string; candidateId: string }> }
) {
  const { id, candidateId } = await context.params;
  return proxyBackendJson(req, `/jobs/${encodeURIComponent(id)}/candidates/${encodeURIComponent(candidateId)}`);
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ id: string; candidateId: string }> }
) {
  const { id, candidateId } = await context.params;
  return proxyBackendJson(req, `/jobs/${encodeURIComponent(id)}/candidates/${encodeURIComponent(candidateId)}`);
}
