import { NextRequest, NextResponse } from 'next/server';
import { getBackendBaseUrl } from '@/lib/backendUrl';
import { computeJdStatsMemory, getJdCandidatesMemory } from '@/lib/clientPortalStore';

export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; jdId: string }> }
) {
  try {
    const { id, jdId } = await params;
    const backendUrl = getBackendBaseUrl();
    const authHeader = req.headers.get('authorization');

    const headers: Record<string, string> = authHeader ? { Authorization: authHeader } : {};

    try {
      const res = await fetch(`${backendUrl}/client-portals/${encodeURIComponent(id)}/jds/${encodeURIComponent(jdId)}/candidates`, {
        headers,
        cache: 'no-store',
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data && Array.isArray(data.candidates) && data.candidates.length > 0) {
        return NextResponse.json(data, { status: res.status });
      }
      if (res.status === 401 || res.status === 403) {
        return NextResponse.json(data || { error: `HTTP ${res.status}` }, { status: res.status });
      }
    } catch {}

    // Secondary lookup against backend /jobs/:jdId/candidates in case client portal lived in Next.js fallback
    // while candidate uploads persisted to the real PostgreSQL backend
    try {
      const jobCandsRes = await fetch(`${backendUrl}/jobs/${encodeURIComponent(jdId)}/candidates`, {
        headers,
        cache: 'no-store',
      });
      const jobCandsData = await jobCandsRes.json().catch(() => null);
      if (jobCandsRes.ok && jobCandsData && Array.isArray(jobCandsData.candidates) && jobCandsData.candidates.length > 0) {
        const mapped = jobCandsData.candidates.map((c: any) => ({
          id: c.id,
          jobId: c.jobId || jdId,
          name: c.name || 'Candidate',
          email: c.email || '',
          phone: c.phone || '',
          location: c.location || 'Remote',
          totalExperience: c.totalExperience || c.total_experience || '0 yrs',
          currentTitle: c.currentTitle || c.current_title || 'Candidate',
          currentCompany: c.currentCompany || c.current_company || '',
          summary: c.summary || '',
          fileName: c.fileName || c.resume_file_url || '',
          skills: Array.isArray(c.skills) ? c.skills : [],
          atsScore: Math.round(Number(c.atsScore ?? c.matchScore ?? 0) || 0),
          matchLevel: c.matchLevel || 'MATCH',
          evaluationId: c.evaluationId || null,
          uploadedBy: {
            id: c.uploadedBy || c.createdBy || '',
            name: c.uploadedByName || 'Recruiter',
            email: '',
            role: 'RECRUITER',
          },
          uploadedAt: c.uploadedAt || new Date().toISOString(),
          workflowStatus: 'PENDING_REVIEW',
          hiringHistory: [],
        }));
        return NextResponse.json({
          success: true,
          jobId: jdId,
          candidates: mapped,
          stats: computeJdStatsMemory(mapped),
        });
      }
    } catch {}

    const list = getJdCandidatesMemory(jdId);
    return NextResponse.json({
      success: true,
      jobId: jdId,
      candidates: list,
      stats: computeJdStatsMemory(list),
      fallback: true,
    });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
