'use client';
// Investigation reports: reading the report ON THE PHONE (typed PDF text, or text recognition of a photo),
// and turning the text into draft rows a doctor checks against the original. Nothing is sent to any outside service.
import { basePath } from './supabase';

export type Analyte = { code: string; name: string; grp: string; aliases: string[]; unit: string | null; ref_low: number | null; ref_high: number | null;
  ref_low_f: number | null; ref_high_f: number | null; plaus_min: number | null; plaus_max: number | null; sort_order: number };
export type DraftRow = { analyte_code: string; name: string; value: string; unit: string; ref_low: string; ref_high: string; line?: string };
export type LabValue = { id: string; report_id: string; patient_id: string; admission_id: string | null; analyte_code: string | null; name: string;
  value_num: number | null; value_text: string | null; unit: string | null; ref_low: number | null; ref_high: number | null; ref_source: string;
  flag: 'H' | 'L' | 'N' | null; report_date: string; source_document_id: string | null; grp: string; sort_order: number;
  plaus_min: number | null; plaus_max: number | null; report_type: string; method: string; verified_by_name: string | null; created_at: string };
export type LabReport = { id: string; patient_id: string; admission_id: string | null; document_id: string | null; report_date: string; report_type: string;
  method: string; raw_text: string | null; draft: DraftRow[]; status: string; status_reason: string | null; created_at: string; verified_at: string | null };

export const REPORT_TYPES = ['Blood', 'CBC', 'RFT / Electrolytes', 'LFT', 'Coagulation', 'Sugar / HbA1c', 'ABG', 'Urine', 'Culture & sensitivity', 'Other'];

// ---------------------------------------------------------------- reading the file on the device
/** Text of a typed (digital) PDF, page by page. Returns '' for a scanned PDF with no text layer. */
async function pdfText(file: File, onProgress: (p: string) => void) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = `${basePath}/vendor/pdf.worker.min.mjs`;
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  const lines: string[] = [];
  for (let i = 1; i <= Math.min(doc.numPages, 10); i++) {
    onProgress(`Reading page ${i} of ${doc.numPages}…`);
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    // Group text items into lines by their vertical position, then left to right.
    const rows = new Map<number, { x: number; s: string }[]>();
    for (const it of tc.items as { str: string; transform: number[] }[]) {
      if (!it.str?.trim()) continue;
      const y = Math.round(it.transform[5] / 3);
      const r = rows.get(y) ?? []; r.push({ x: it.transform[4], s: it.str }); rows.set(y, r);
    }
    [...rows.entries()].sort((a, b) => b[0] - a[0]).forEach(([, r]) => lines.push(r.sort((a, b) => a.x - b.x).map((x) => x.s).join(' ')));
  }
  return lines.join('\n');
}

/** First page of a scanned PDF as an image, for text recognition. */
async function pdfFirstPageImage(file: File) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = `${basePath}/vendor/pdf.worker.min.mjs`;
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  const page = await doc.getPage(1);
  const vp = page.getViewport({ scale: 2.5 });
  const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
  await page.render({ canvasContext: c.getContext('2d')!, viewport: vp }).promise;
  return c;
}

/** Text recognition of a photo, running inside the phone's browser (files served from our own site). */
async function ocr(img: File | HTMLCanvasElement, onProgress: (p: string) => void) {
  const { createWorker } = await import('tesseract.js');
  const worker = await createWorker('eng', 1, {
    workerPath: `${basePath}/vendor/tesseract/worker.min.js`,
    corePath: `${basePath}/vendor/tesseract/core`,
    langPath: `${basePath}/vendor/tesseract/lang`,
    logger: (m: { status: string; progress: number }) => onProgress(`${m.status.replace('recognizing text', 'Reading text')} ${Math.round((m.progress ?? 0) * 100)}%`),
  });
  try {
    await worker.setParameters({ preserve_interword_spaces: '1' } as never);
    const { data } = await worker.recognize(img);
    return data.text;
  } finally { await worker.terminate(); }
}

/** Read a report file on the device. PDFs with text are read directly; photos and scans use text recognition. */
export async function readReport(file: File, onProgress: (p: string) => void): Promise<{ text: string; method: 'pdf_text' | 'ocr' }> {
  if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
    onProgress('Opening PDF…');
    const t = await pdfText(file, onProgress);
    if (t.replace(/\s/g, '').length > 40) return { text: t, method: 'pdf_text' };
    onProgress('Scanned PDF — reading the image…');
    return { text: await ocr(await pdfFirstPageImage(file), onProgress), method: 'ocr' };
  }
  onProgress('Preparing text recognition (first time takes longer)…');
  return { text: await ocr(file, onProgress), method: 'ocr' };
}

// ---------------------------------------------------------------- turning text into draft rows
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NUM = String.raw`[<>]?\s*\d{1,7}(?:[.,]\d{1,3})?`;
const UNIT = String.raw`(?:g\/dl|gm\/dl|gm%|g%|mg\/dl|mg\/l|mmol\/l|meq\/l|u\/l|iu\/l|cells\/cumm|cells\/cu\.?mm|\/cumm|\/cu\.?mm|\/µl|\/ul|10\^3\/µl|10\^3\/ul|x10\^3\/ul|thou\/cumm|lakhs?\/cumm|lakhs?|%|fl|pg|mm\/hr|mm\s*hg|mmhg|sec(?:onds)?|s|ng\/ml)`;

/** Find known tests in each line: name, the first number after it, its unit and a printed reference range.
 *  Short names (Hb, K, Na, PT) count only at the start of a line, to avoid false matches. Every row is a draft. */
export function parseReport(text: string, analytes: Analyte[]): DraftRow[] {
  const pairs = analytes.flatMap((a) => a.aliases.map((al) => ({ a, al: al.toLowerCase() }))).sort((x, y) => y.al.length - x.al.length);
  const rows: DraftRow[] = []; const seen = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/[|_]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (line.length < 3) continue;
    const low = line.toLowerCase();
    for (const { a, al } of pairs) {
      if (seen.has(a.code)) continue;
      const short = al.length <= 3;
      const re = new RegExp(`${short ? String.raw`^(?:\d+[.)]?\s*)?` : String.raw`(?:^|[^a-z])`}${esc(al)}(?![a-z])`, 'i');
      const m = re.exec(low);
      if (!m) continue;
      const rest = line.slice(m.index + m[0].length);
      const v = new RegExp(`(${NUM})\\s*(${UNIT})?`, 'i').exec(rest);
      if (!v) continue;
      const after = rest.slice((v.index ?? 0) + v[0].length);
      const range = /(\d+(?:\.\d+)?)\s*(?:-|–|to)\s*(\d+(?:\.\d+)?)/i.exec(after);
      const unit2 = !v[2] ? new RegExp(`^\\s*(${UNIT})`, 'i').exec(after)?.[1] : undefined;
      rows.push({ analyte_code: a.code, name: a.name, value: v[1].replace(/\s/g, '').replace(',', '.'), unit: (v[2] ?? unit2 ?? '').trim(),
        ref_low: range?.[1] ?? '', ref_high: range?.[2] ?? '', line });
      seen.add(a.code);
      break;
    }
  }
  return rows.sort((x, y) => (analytes.find((a) => a.code === x.analyte_code)?.sort_order ?? 999) - (analytes.find((a) => a.code === y.analyte_code)?.sort_order ?? 999));
}

/** Spellings of the same unit, so harmless differences are not flagged. */
export function normUnit(u: string) {
  const x = u.toLowerCase().replace(/\s/g, '').replace('µ', 'u');
  const map: Record<string, string> = { 'gm/dl': 'g/dl', 'gm%': 'g/dl', 'g%': 'g/dl', sec: 's', seconds: 's', 'meq/l': 'mmol/l', 'iu/l': 'u/l',
    lakhs: 'lakhs/cumm', lakh: 'lakhs/cumm', 'lakh/cumm': 'lakhs/cumm', '/cumm': 'cells/cumm', '/cu.mm': 'cells/cumm', '/cumm.': 'cells/cumm', 'cells/cu.mm': 'cells/cumm', 'mmhg': 'mmhg' };
  return map[x] ?? x;
}

/** Reasons a row needs a second look before it is saved. Never changes the value. */
export function rowWarnings(r: DraftRow, a?: Analyte): string[] {
  const w: string[] = [];
  const n = Number(r.value.replace(/[<>\s]/g, ''));
  if (r.value.trim() === '') w.push('No value');
  else if (Number.isNaN(n)) w.push('Not a number — saved as text');
  else if (a && ((a.plaus_min != null && n < Number(a.plaus_min)) || (a.plaus_max != null && n > Number(a.plaus_max)))) w.push('Unusual value — check digits and unit');
  if (a?.unit && !r.unit.trim()) w.push(`Unit not read — check the report (usually ${a.unit})`);
  else if (a?.unit && r.unit && normUnit(r.unit) !== normUnit(a.unit)) w.push(`Unit differs from usual (${a.unit}) — check before comparing`);
  if ((r.ref_low && Number.isNaN(Number(r.ref_low))) || (r.ref_high && Number.isNaN(Number(r.ref_high)))) w.push('Range not a number');
  return w;
}

/** High / Low against a range, the same rule the server uses. */
export function flagOf(value: string, lo?: number | string | null, hi?: number | string | null): 'H' | 'L' | 'N' | null {
  const n = Number(String(value).replace(/[<>\s]/g, ''));
  const l = lo === '' || lo == null ? null : Number(lo), h = hi === '' || hi == null ? null : Number(hi);
  if (Number.isNaN(n) || (l == null && h == null)) return null;
  if (l != null && n < l) return 'L'; if (h != null && n > h) return 'H'; return 'N';
}
