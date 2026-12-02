import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export const dynamic = 'force-dynamic';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ token: string; candidateId: string }> }
) {
  const { token, candidateId } = await params;
  return proxyBackendJson(
    req,
    `/public/client-shares/${encodeURIComponent(token)}/candidates/${encodeURIComponent(candidateId)}/status`
  );
}
