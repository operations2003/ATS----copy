import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ candidateId: string }> }
) {
  const { candidateId } = await context.params;
  return proxyBackendJson(req, `/candidates/${encodeURIComponent(candidateId)}/profile`);
}
