import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export const dynamic = 'force-dynamic';

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; batchId: string; itemId: string }> }
) {
  const { id, batchId, itemId } = await params;
  return proxyBackendJson(
    req,
    `/jobs/${encodeURIComponent(id)}/candidates/batch/${encodeURIComponent(batchId)}/items/${encodeURIComponent(itemId)}/retry`
  );
}
