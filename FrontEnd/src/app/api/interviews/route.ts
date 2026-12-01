import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  return proxyBackendJson(req, '/interviews');
}

export async function POST(req: NextRequest) {
  return proxyBackendJson(req, '/interviews');
}
