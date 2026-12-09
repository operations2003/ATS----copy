import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';
import { buildCandidateCvFallbackPdf } from '@/lib/clientPdfGenerator';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ candidateId: string }> }
) {
  try {
    const { candidateId } = await params;
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');
    const authHeaders: HeadersInit = authHeader ? { Authorization: authHeader } : {};

    const search = req.nextUrl.search || '';
    const res = await fetch(
      `${backendUrl}/candidates/${encodeURIComponent(candidateId)}/cv${search}`,
      { headers: authHeaders, cache: 'no-store' }
    );

    if (res.ok) {
      const buf = await res.arrayBuffer();
      const headers = new Headers();
      headers.set('Content-Type', res.headers.get('content-type') || 'application/octet-stream');
      const disp = res.headers.get('content-disposition');
      if (disp) headers.set('Content-Disposition', disp);
      const fname = res.headers.get('x-candidate-file-name');
      if (fname) headers.set('X-Candidate-File-Name', fname);
      const fb = res.headers.get('x-cv-fallback');
      if (fb) headers.set('X-CV-Fallback', fb);
      headers.set('Access-Control-Expose-Headers', 'Content-Disposition, X-Candidate-File-Name, X-CV-Fallback');
      return new NextResponse(buf, { status: 200, headers });
    }

    const cRes = await fetch(
      `${backendUrl}/candidates/${encodeURIComponent(candidateId)}`,
      { headers: authHeaders, cache: 'no-store' }
    ).catch(() => null);
    const json = cRes && cRes.ok ? await cRes.json().catch(() => null) : null;
    const candData = json?.candidate || json;

    if (
      candData &&
      (candData.rawText || candData.raw_text || candData.summary || (candData.skills && candData.skills.length > 0) || (candData.experience && candData.experience.length > 0))
    ) {
      const pdfBytes = buildCandidateCvFallbackPdf({
        ...candData,
        rawText: candData.rawText || candData.raw_text || '',
        currentTitle: candData.currentTitle || candData.current_title || '',
        currentCompany: candData.currentCompany || candData.current_company || '',
        totalExperience: candData.totalExperience || candData.total_experience || '',
      });
      const baseName = String(candData.fileName || candData.name || 'Candidate_CV')
        .replace(/\.[^.]+$/, '')
        .replace(/[^\w.\- ()]/g, '_');
      return new NextResponse(Buffer.from(pdfBytes), {
        status: 200,
        headers: {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="${baseName}.pdf"`,
          'X-Candidate-File-Name': `${baseName}.pdf`,
          'X-CV-Fallback': 'generated-from-profile',
          'Access-Control-Expose-Headers': 'Content-Disposition, X-Candidate-File-Name, X-CV-Fallback',
        },
      });
    }

    const errData = await res.json().catch(() => ({ error: `Original uploaded CV file is not stored on server (HTTP ${res.status}).` }));
    return NextResponse.json(errData, { status: res.status });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || 'Failed to download candidate CV' },
      { status: 503 }
    );
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ candidateId: string }> }
) {
  try {
    const { candidateId } = await params;
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');
    const fd = await req.formData();

    const res = await fetch(
      `${backendUrl}/candidates/${encodeURIComponent(candidateId)}/cv`,
      {
        method: 'POST',
        headers: authHeader ? { Authorization: authHeader } : {},
        body: fd,
      }
    );

    const data = await res.json().catch(() => ({}));
    return NextResponse.json(data, { status: res.status });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || 'Failed to upload original candidate CV' },
      { status: 503 }
    );
  }
}
