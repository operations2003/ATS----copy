import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; candidateId: string }> }
) {
  const { id, candidateId } = await params;
  return proxyBackendJson(
    req,
    `/jobs/${encodeURIComponent(id)}/candidates/${encodeURIComponent(candidateId)}/decision-intelligence`
  );
}
