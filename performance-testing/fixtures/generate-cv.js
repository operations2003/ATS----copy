/**
 * Deterministic Minimal Valid PDF Generator (compatible with Grafana k6 JS & Node.js)
 * Produces an authentic %PDF-1.4 document with clean ASCII text streams
 * so both pdf-parse and mock/Python parsers extract candidate fields cleanly.
 */

export function escapePdfText(str) {
  return String(str || '')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/[^\x20-\x7E]/g, ' ');
}

export function buildTestCvPdf({
  fullName,
  email,
  phone,
  location = 'Bengaluru, India',
  title = 'Senior Customer Support Executive',
  experienceYears = '4 Years',
  skills = 'Customer Support, Voice Process, CRM, Escalation Management, Communication, SQL, Excel',
  uniqueTag = 'loadtest',
}) {
  const lines = [
    `Name: ${fullName}`,
    `Email: ${email}`,
    `Phone: ${phone}`,
    `Location: ${location}`,
    `Current Role: ${title}`,
    `Experience: ${experienceYears}`,
    `Skills: ${skills}`,
    `Education: B.Tech Computer Science 2019`,
    `Work History: Support Lead at TaskFlow Technologies (2021 - Present)`,
    `Summary: Proven experience managing enterprise client SLAs, voice/chat support, and analytics.`,
    `Ref: ${uniqueTag}`,
  ];

  const streamOps = ['BT', '/F1 11 Tf', '50 750 Td', '16 TL'];
  for (let i = 0; i < lines.length; i++) {
    const escaped = escapePdfText(lines[i]);
    streamOps.push(`(${escaped}) Tj`);
    if (i < lines.length - 1) streamOps.push('T*');
  }
  streamOps.push('ET');
  const streamContent = streamOps.join('\n');

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${streamContent.length} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(pdf.length);
    pdf += obj;
  }

  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;

  const bytes = new Uint8Array(pdf.length);
  for (let i = 0; i < pdf.length; i++) {
    bytes[i] = pdf.charCodeAt(i) & 0xff;
  }
  return bytes;
}
