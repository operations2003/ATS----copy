import http from 'http';

const PORT = Number(process.env.MOCK_AI_PORT || 8055);
const PARSE_DELAY_MS = Number(process.env.MOCK_PARSE_DELAY_MS || 80);
const EVAL_DELAY_MS = Number(process.env.MOCK_EVAL_DELAY_MS || 120);
const SIMULATE_429_EVERY = Number(process.env.SIMULATE_429_EVERY || 0);

let requestCounter = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', mode: 'staging-mock-ai' }));
    return;
  }

  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const bodyBuf = Buffer.concat(chunks);
  requestCounter++;

  if (SIMULATE_429_EVERY > 0 && requestCounter % SIMULATE_429_EVERY === 0) {
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
    res.end(JSON.stringify({ error: 'Simulated rate limit backoff' }));
    return;
  }

  if (req.method === 'POST' && req.url?.startsWith('/parse-document')) {
    await sleep(PARSE_DELAY_MS);
    const bodyText = bodyBuf.toString('latin1');
    const nameMatch = bodyText.match(/Name:\s*([A-Za-z0-9 _-]{3,50})/i);
    const emailMatch = bodyText.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
    const phoneMatch = bodyText.match(/(\+91[- ]?[6-9]\d{9})/);
    const candidateName = nameMatch ? nameMatch[1].trim() : `Staging Candidate ${requestCounter}`;
    const email = emailMatch ? emailMatch[1].trim().toLowerCase() : `cand.${requestCounter}@staging.local`;
    const phone = phoneMatch ? phoneMatch[1].trim() : `+91 98${String(10000000 + requestCounter).slice(-8)}`;

    const extractedText = [
      candidateName,
      `Email: ${email}`,
      `Phone: ${phone}`,
      'Location: Bengaluru, India',
      'Current Title: Senior Customer Support & Operations Specialist',
      'Total Experience: 4.5 Years',
      'Skills: Customer Support, CRM, English Communication, Voice Process, Troubleshooting, SQL, Excel',
      'Summary: Experienced customer support specialist handling escalations, SLA adherence, and enterprise clients.',
    ].join('\n');

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        fileName: 'cv.pdf',
        fileType: 'pdf',
        pageCount: 1,
        extractionMethod: 'staging-mock-pymupdf',
        ocrUsed: false,
        textQuality: 'HIGH',
        characterCount: extractedText.length,
        wordCount: extractedText.split(/\s+/).length,
        text: extractedText,
        normalizedText: extractedText,
        candidateName,
        email,
        phone,
        skills: ['Customer Support', 'CRM', 'Communication', 'Troubleshooting', 'SQL', 'Excel'],
        yearsOfExperience: '4.5',
        currentTitle: 'Senior Customer Support & Operations Specialist',
        summary: 'Experienced specialist in customer support operations and SLA management.',
      })
    );
    return;
  }

  if (req.method === 'POST' && req.url?.startsWith('/evaluate-ai')) {
    await sleep(EVAL_DELAY_MS);
    let parsed = {};
    try {
      parsed = JSON.parse(bodyBuf.toString('utf8'));
    } catch {}
    const reqs = Array.isArray(parsed.requirements) ? parsed.requirements : [];
    const assessed = reqs.map((r) => ({
      requirement: r.requirement || 'General Requirement',
      category: r.category || 'skills',
      mandatory: Boolean(r.is_mandatory),
      status: 'MATCHED',
      confidence: 0.88,
      evidence: `Matched against staging CV skills & 4.5 yrs experience.`,
    }));

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        success: true,
        requirements: assessed,
        model: 'staging-mock-minilm',
      })
    );
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Unknown mock endpoint' }));
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`STAGING_MOCK_AI_READY=http://127.0.0.1:${PORT}`);
});

const shutdown = () => {
  server.close(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
