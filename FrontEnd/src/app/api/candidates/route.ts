import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  return proxyBackendJson(request, '/candidates');
}

export async function POST(request: NextRequest) {
  return proxyBackendJson(request, '/candidates');
}
