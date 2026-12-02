import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export const dynamic = 'force-dynamic';

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; requirementId: string }> }
) {
  const { id, requirementId } = await params;
  return proxyBackendJson(req, `/jobs/${encodeURIComponent(id)}/requirements/${encodeURIComponent(requirementId)}`);
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; requirementId: string }> }
) {
  const { id, requirementId } = await params;
  return proxyBackendJson(req, `/jobs/${encodeURIComponent(id)}/requirements/${encodeURIComponent(requirementId)}`);
}
