import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ candidateId: string }> }
) {
  const { candidateId } = await params;
  return proxyBackendJson(req, `/candidates/${encodeURIComponent(candidateId)}/submission-details`);
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ candidateId: string }> }
) {
  const { candidateId } = await params;
  return proxyBackendJson(req, `/candidates/${encodeURIComponent(candidateId)}/submission-details`);
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ candidateId: string }> }
) {
  const { candidateId } = await params;
  return proxyBackendJson(req, `/candidates/submission-details/${encodeURIComponent(candidateId)}`);
}
