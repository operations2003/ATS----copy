import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export const dynamic = 'force-dynamic';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; shareId: string }> }
) {
  const { id, shareId } = await params;
  return proxyBackendJson(
    req,
    `/jobs/${encodeURIComponent(id)}/client-shares/${encodeURIComponent(shareId)}/candidates`
  );
}
