export type LocationFitStatus =
  | 'MATCHED'
  | 'METRO_MATCH'
  | 'REMOTE'
  | 'MISMATCH'
  | 'UNKNOWN';

export interface LocationCompatibilityResult {
  status: LocationFitStatus;
  score: number;
  penalty: number;
  candidateLocation: string;
  jobLocation: string;
  workMode: string;
  reason: string;
}

export const LOCATION_METRO_CLUSTERS: Record<string, string[]> = {
  NCR: [
    'delhi ncr',
    'ncr',
    'new delhi',
    'delhi',
    'gurugram',
    'gurgaon',
    'noida',
    'greater noida',
    'faridabad',
    'ghaziabad',
  ],
  BENGALURU: ['bengaluru', 'bangalore', 'blr'],
  MUMBAI: [
    'mumbai',
    'navi mumbai',
    'thane',
    'powai',
    'andheri',
    'bandra',
    'kalyan',
    'dombivli',
  ],
  HYDERABAD: [
    'hyderabad',
    'secunderabad',
    'cyberabad',
    'hitech city',
    'gachibowli',
    'madhapur',
  ],
  PUNE: ['pune', 'pimpri', 'chinchwad', 'hinjewadi', 'wakad'],
  CHENNAI: ['chennai', 'madras', 'tambaram', 'omr'],
  KOLKATA: ['kolkata', 'calcutta', 'salt lake', 'new town'],
  AHMEDABAD: ['ahmedabad', 'gandhinagar'],
  CHANDIGARH: ['chandigarh', 'mohali', 'panchkula', 'zirakpur'],
  JAIPUR: ['jaipur'],
  INDORE: ['indore'],
  KOCHI: ['kochi', 'cochin', 'ernakulam'],
};

const LOCATION_NOISE_TOKENS = new Set([
  'india',
  'remote',
  'hybrid',
  'onsite',
  'on-site',
  'work',
  'from',
  'home',
  'wfh',
  'sector',
  'phase',
  'block',
  'road',
  'street',
  'lane',
  'nagar',
  'vihar',
  'colony',
  'park',
  'city',
  'pin',
  'pincode',
  'state',
  'location',
  'preferred',
  'required',
  'only',
  'locals',
  'candidates',
  'based',
  'uttar',
  'pradesh',
  'haryana',
  'karnataka',
  'maharashtra',
  'telangana',
  'tamil',
  'nadu',
  'kerala',
  'gujarat',
  'rajasthan',
  'west',
  'bengal',
]);

function normalizeTextForLoc(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[_/|()[\]]+/g, ' ')
    .replace(/[-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractCityTokens(raw: string): string[] {
  return normalizeTextForLoc(raw)
    .split(/[\s,;]+/)
    .map((t) => t.trim())
    .filter(
      (t) =>
        t.length >= 3 &&
        !/^\d+$/.test(t) &&
        !LOCATION_NOISE_TOKENS.has(t),
    );
}

function findMatchingMetros(locNormalized: string): Set<string> {
  const matched = new Set<string>();
  for (const [metro, aliases] of Object.entries(LOCATION_METRO_CLUSTERS)) {
    for (const alias of aliases) {
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i').test(locNormalized)) {
        matched.add(metro);
        break;
      }
    }
  }
  return matched;
}

/**
 * Extracts a candidate's location signal from raw resume/profile text when the structured location field is empty.
 */
export function extractLocationSignalFromText(rawText?: string | null): string {
  const text = String(rawText || '').trim();
  if (!text) return '';

  const explicitMatch = text.match(
    /(?:^|\n)\s*(?:current\s+location|location|city|address|residing\s+at)\s*[:\-]\s*([^\n|]{2,60})/i,
  );
  if (explicitMatch && explicitMatch[1]) {
    return explicitMatch[1].trim();
  }

  // Fallback: inspect resume header (top 500 chars) for known city names
  const headerSlice = normalizeTextForLoc(text.slice(0, 500));
  for (const aliases of Object.values(LOCATION_METRO_CLUSTERS)) {
    for (const alias of aliases) {
      if (alias === 'ncr' || alias === 'blr' || alias === 'omr') continue;
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i').test(headerSlice)) {
        return alias.replace(/\b\w/g, (ch) => ch.toUpperCase());
      }
    }
  }
  return '';
}

/**
 * Evaluates location and work-mode compatibility between a job and candidate.
 * Supports city normalization, metro clusters (e.g., New Delhi <-> Sector 18 Gurugram NCR),
 * Remote/Pan-India roles, and onsite/hybrid mismatch penalties.
 */
export function evaluateLocationCompatibility(params: {
  jobLocation?: string | null;
  workMode?: string | null;
  candidateLocation?: string | null;
  candidateTextFallback?: string | null;
}): LocationCompatibilityResult {
  const jobLocation = String(params.jobLocation || '').trim();
  const workMode = String(params.workMode || '').trim();
  const workModeLower = workMode.toLowerCase();
  const jobLocNorm = normalizeTextForLoc(jobLocation);

  const explicitCandLoc = String(params.candidateLocation || '').trim();
  const resolvedCandLoc =
    explicitCandLoc && explicitCandLoc.toLowerCase() !== 'unknown'
      ? explicitCandLoc
      : extractLocationSignalFromText(params.candidateTextFallback);

  const isRemoteJob =
    workModeLower === 'remote' ||
    /\b(remote|work\s*from\s*home|wfh|pan\s*india|anywhere)\b/i.test(jobLocNorm);

  if (isRemoteJob) {
    return {
      status: 'REMOTE',
      score: 14,
      penalty: 0,
      candidateLocation: resolvedCandLoc,
      jobLocation: jobLocation || 'Remote',
      workMode: workMode || 'Remote',
      reason: 'Remote / Pan-India friendly role',
    };
  }

  const jobTokens = extractCityTokens(jobLocation);
  const jobMetros = findMatchingMetros(jobLocNorm);

  if (!jobLocation || (jobTokens.length === 0 && jobMetros.size === 0)) {
    return {
      status: 'UNKNOWN',
      score: 10,
      penalty: 0,
      candidateLocation: resolvedCandLoc,
      jobLocation,
      workMode,
      reason: 'Job location not restricted',
    };
  }

  if (!resolvedCandLoc || resolvedCandLoc.length < 2) {
    return {
      status: 'UNKNOWN',
      score: 5,
      penalty: 0,
      candidateLocation: '',
      jobLocation,
      workMode,
      reason: 'Candidate location not specified',
    };
  }

  const candLocNorm = normalizeTextForLoc(resolvedCandLoc);
  const candTokens = extractCityTokens(resolvedCandLoc);
  const candMetros = findMatchingMetros(candLocNorm);

  const exactTokenHit =
    jobTokens.length > 0 &&
    candTokens.some((ct) =>
      jobTokens.some((jt) => ct === jt || (ct.length >= 4 && jt.length >= 4 && (ct.includes(jt) || jt.includes(ct)))),
    );

  if (exactTokenHit) {
    return {
      status: 'MATCHED',
      score: 16,
      penalty: 0,
      candidateLocation: resolvedCandLoc,
      jobLocation,
      workMode,
      reason: `Location match: ${resolvedCandLoc}`,
    };
  }

  const sharedMetros = Array.from(jobMetros).filter((m) => candMetros.has(m));
  if (sharedMetros.length > 0) {
    return {
      status: 'METRO_MATCH',
      score: 14,
      penalty: 0,
      candidateLocation: resolvedCandLoc,
      jobLocation,
      workMode,
      reason: `Regional (${sharedMetros[0]}) match: ${resolvedCandLoc} for ${jobLocation}`,
    };
  }

  if (/\b(remote|pan\s*india|relocat|anywhere|open\s+to\s+relocate)\b/i.test(candLocNorm)) {
    return {
      status: 'UNKNOWN',
      score: 7,
      penalty: 0,
      candidateLocation: resolvedCandLoc,
      jobLocation,
      workMode,
      reason: `Candidate location flexible (${resolvedCandLoc})`,
    };
  }

  if (workModeLower === 'hybrid') {
    return {
      status: 'MISMATCH',
      score: 2,
      penalty: 4,
      candidateLocation: resolvedCandLoc,
      jobLocation,
      workMode,
      reason: `Location mismatch (Hybrid): ${resolvedCandLoc} vs ${jobLocation}`,
    };
  }

  return {
    status: 'MISMATCH',
    score: 0,
    penalty: 8,
    candidateLocation: resolvedCandLoc,
    jobLocation,
    workMode,
    reason: `Location mismatch: ${resolvedCandLoc} vs ${jobLocation}`,
  };
}
