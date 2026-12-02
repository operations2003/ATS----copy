import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export async function POST(req: NextRequest) {
  return proxyBackendJson(req, '/evaluations/verify-score');
}
