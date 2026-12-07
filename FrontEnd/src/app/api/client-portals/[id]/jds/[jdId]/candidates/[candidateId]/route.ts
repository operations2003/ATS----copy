import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export const dynamic = 'force-dynamic';

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ id: string; jdId: string; candidateId: string }> }
) {
  const { id, jdId, candidateId } = await context.params;
  return proxyBackendJson(
    req,
    `/client-portals/${encodeURIComponent(id)}/jds/${encodeURIComponent(jdId)}/candidates/${encodeURIComponent(candidateId)}`
  );
}
