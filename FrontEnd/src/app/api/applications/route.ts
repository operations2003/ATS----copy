import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const qs = req.nextUrl.search || '';
  return proxyBackendJson(req, `/applications${qs}`);
}

export async function POST(req: NextRequest) {
  return proxyBackendJson(req, '/applications');
}
