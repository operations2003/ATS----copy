import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; jdId: string }> }
) {
  const { id, jdId } = await params;
  return proxyBackendJson(
    req,
    `/client-portals/${encodeURIComponent(id)}/jds/${encodeURIComponent(jdId)}/candidates`
  );
}
