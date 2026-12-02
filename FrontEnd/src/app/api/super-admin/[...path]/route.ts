import { NextRequest } from 'next/server';
import { proxyBackendJson } from '@/lib/proxyBackend';

export const dynamic = 'force-dynamic';

async function handle(req: NextRequest, params: Promise<{ path: string[] }>) {
  const { path } = await params;
  const segments = (Array.isArray(path) ? path : [path]).filter(Boolean);
  const pathStr = segments.map((s) => encodeURIComponent(s)).join('/');
  return proxyBackendJson(req, `/super-admin/${pathStr}`);
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  return handle(req, params);
}
export async function POST(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  return handle(req, params);
}
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  return handle(req, params);
}
export async function PUT(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  return handle(req, params);
}
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }) {
  return handle(req, params);
}
