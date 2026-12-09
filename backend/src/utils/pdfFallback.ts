/**
 * Zero-dependency pure TypeScript PDF-1.4 fallback generator.
 * Uses standard Type1 Helvetica fonts without external .afm or .cjs font files
 * so PDF generation never fails in serverless runtimes (Vercel/AWS Lambda).
 */

function escapePdfText(text?: string | null): string {
  if (!text) return '';
  return String(text)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, ' ');
}

function approxTextWidth(text: string, fontSize: number): number {
  let width = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const code = text.charCodeAt(i);
    if (ch === ' ' || 'ijlI1.:;,!|'.includes(ch)) width += 0.28;
    else if ('mwMW@'.includes(ch)) width += 0.85;
    else if (code >= 65 && code <= 90) width += 0.68;
    else width += 0.52;
  }
  return width * fontSize;
}

function wrapText(text: string, maxWidth: number, fontSize: number): string[] {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    const test = cur ? `${cur} ${w}` : w;
    if (approxTextWidth(test, fontSize) > maxWidth && cur) {
      lines.push(cur);
      cur = w;
    } else {
      cur = test;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

export interface SimplePdfOptions {
  title: string;
  subtitle?: string;
  contactLine?: string;
  bodyText: string;
  footer?: string;
}

export function buildSimplePdfBuffer(opts: SimplePdfOptions): Buffer {
  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const left = 44;
  const maxWidth = pageWidth - left * 2;
  const toPdfY = (topY: number) => (pageHeight - topY).toFixed(2);

  const pages: string[][] = [[]];
  let curPage = pages[0];
  let curY = 50;

  const ensureSpace = (needed: number) => {
    if (curY + needed > pageHeight - 48) {
      curPage = [];
      pages.push(curPage);
      curY = 50;
    }
  };

  const pushText = (
    text: string,
    font: 'F1' | 'F2' | 'F3',
    size: number,
    rgb = '0.06 0.09 0.16',
    lineHeight = size + 4
  ) => {
    const paragraphs = String(text || '').replace(/\r\n/g, '\n').split('\n');
    for (const para of paragraphs) {
      if (!para.trim()) {
        curY += lineHeight * 0.55;
        continue;
      }
      const wrapped = wrapText(para, maxWidth, size);
      for (const line of wrapped) {
        ensureSpace(lineHeight);
        curPage.push(
          `BT ${rgb} rg /${font} ${size} Tf ${left} ${toPdfY(curY)} Td (${escapePdfText(line)}) Tj ET`
        );
        curY += lineHeight;
      }
    }
  };

  pushText(opts.title || 'Candidate CV', 'F2', 16, '0.06 0.09 0.16', 22);
  if (opts.subtitle) pushText(opts.subtitle, 'F3', 10, '0.28 0.33 0.41', 14);
  if (opts.contactLine) pushText(opts.contactLine, 'F1', 9.5, '0.28 0.33 0.41', 14);
  curY += 6;

  if (opts.bodyText) {
    pushText(opts.bodyText, 'F1', 9.5, '0.08 0.10 0.15', 13.5);
  }

  if (opts.footer) {
    for (let i = 0; i < pages.length; i++) {
      pages[i].push(
        `BT 0.58 0.64 0.72 rg /F1 7.5 Tf 44 24 Td (${escapePdfText(
          `${opts.footer} • Page ${i + 1} of ${pages.length}`
        )}) Tj ET`
      );
    }
  }

  const objects: string[] = [];
  const pageObjIds: number[] = [];
  let nextObjId = 6;
  const dynamicObjs: Array<{ id: number; body: string }> = [];

  for (const cmds of pages) {
    const streamStr = cmds.join('\n');
    const pageId = nextObjId++;
    const contentId = nextObjId++;
    pageObjIds.push(pageId);
    dynamicObjs.push({
      id: pageId,
      body: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Contents ${contentId} 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> >>`,
    });
    dynamicObjs.push({
      id: contentId,
      body: `<< /Length ${streamStr.length} >>\nstream\n${streamStr}\nendstream`,
    });
  }

  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjIds.length} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  objects[5] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique /Encoding /WinAnsiEncoding >>';
  for (const dyn of dynamicObjs) objects[dyn.id] = dyn.body;

  const totalObjs = nextObjId - 1;
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let i = 1; i <= totalObjs; i++) {
    offsets[i] = out.length;
    out += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const startxref = out.length;
  out += `xref\n0 ${totalObjs + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= totalObjs; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${totalObjs + 1} /Root 1 0 R >>\nstartxref\n${startxref}\n%%EOF\n`;

  return Buffer.from(out, 'latin1');
}
