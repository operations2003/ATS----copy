import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export const dynamic = 'force-dynamic';

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; shareId: string; candidateId: string }> }
) {
  const { id, shareId, candidateId } = await params;
  return proxyBackendJson(
    req,
    `/jobs/${encodeURIComponent(id)}/client-shares/${encodeURIComponent(shareId)}/candidates/${encodeURIComponent(candidateId)}`
  );
}
