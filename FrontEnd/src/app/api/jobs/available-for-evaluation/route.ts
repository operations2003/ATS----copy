import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export async function GET(req: NextRequest) {
  return proxyBackendJson(req, '/jobs/available-for-evaluation');
}
