import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ candidateId: string }> }
) {
  const { candidateId } = await context.params;
  return proxyBackendJson(req, `/candidates/${encodeURIComponent(candidateId)}`);
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ candidateId: string }> }
) {
  const { candidateId } = await context.params;
  return proxyBackendJson(req, `/candidates/${encodeURIComponent(candidateId)}`);
}

export async function PUT(
  req: NextRequest,
  context: { params: Promise<{ candidateId: string }> }
) {
  const { candidateId } = await context.params;
  return proxyBackendJson(req, `/candidates/${encodeURIComponent(candidateId)}`);
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ candidateId: string }> }
) {
  const { candidateId } = await context.params;
  return proxyBackendJson(req, `/candidates/${encodeURIComponent(candidateId)}`);
}
