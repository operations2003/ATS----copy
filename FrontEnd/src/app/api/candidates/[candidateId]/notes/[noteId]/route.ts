import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export const dynamic = 'force-dynamic';

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ candidateId: string; noteId: string }> }
) {
  const { candidateId, noteId } = await context.params;
  return proxyBackendJson(req, `/candidates/${encodeURIComponent(candidateId)}/notes/${encodeURIComponent(noteId)}`);
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ candidateId: string; noteId: string }> }
) {
  const { candidateId, noteId } = await context.params;
  return proxyBackendJson(req, `/candidates/${encodeURIComponent(candidateId)}/notes/${encodeURIComponent(noteId)}`);
}
