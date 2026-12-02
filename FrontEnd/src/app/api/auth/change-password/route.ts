import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export async function PATCH(req: NextRequest) {
  return proxyBackendJson(req, '/auth/change-password');
}
