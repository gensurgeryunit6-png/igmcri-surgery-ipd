// Shared ward-round helpers: field definitions, amendment overlay, formatting.

export const STATUSES = [
  { v: 'stable', label: 'Stable' },
  { v: 'improving', label: 'Improving' },
  { v: 'worsening', label: 'Worsening' },
  { v: 'critical', label: 'Critical' },
  { v: 'close_monitoring', label: 'Close monitoring' },
] as const;

export const ROUND_TYPES = [
  { v: 'morning', label: 'Morning' },
  { v: 'evening', label: 'Evening' },
  { v: 'consultant', label: 'Consultant' },
  { v: 'night', label: 'Night' },
  { v: 'other', label: 'Other' },
] as const;

/** Text fields of an entry, in the order they are written and printed. `main` ones show by default. */
export const TEXT_FIELDS = [
  { k: 'complaints', label: 'Current complaints', main: true },
  { k: 'general_exam', label: 'General examination', main: false },
  { k: 'systemic_exam', label: 'Systemic examination', main: false },
  { k: 'investigation_summary', label: 'Relevant investigation results', main: false },
  { k: 'current_treatment', label: 'Current treatment', main: false },
  { k: 'assessment', label: 'Clinical assessment', main: false },
  { k: 'plan', label: 'Plan for the day', main: true },
  { k: 'consultant_instructions', label: 'Consultant instructions', main: false },
  { k: 'discharge_plan', label: 'Discharge plan', main: false },
] as const;
export type TextField = (typeof TEXT_FIELDS)[number]['k'];

export const VITALS = [
  { k: 'pulse', label: 'Pulse', mode: 'numeric' },
  { k: 'bp', label: 'BP', mode: 'text' },
  { k: 'temp', label: 'Temp °F', mode: 'decimal' },
  { k: 'spo2', label: 'SpO₂ %', mode: 'numeric' },
  { k: 'rr', label: 'RR', mode: 'numeric' },
  { k: 'urine', label: 'Urine ml', mode: 'numeric' },
  { k: 'drain', label: 'Drain ml', mode: 'numeric' },
] as const;

export type Entry = {
  id: string; admission_id: string; unit_id: string; round_at: string; round_type: string; postop_day: number | null;
  clinical_status: string; vitals: Record<string, string>; entered_by: string; verified_by: string | null; verified_at: string | null;
  wound?: Wound | null; drains?: Drain[] | null; intake_output?: IntakeOutput | null;
  author?: { full_name: string } | null; verifier?: { full_name: string } | null;
} & Record<TextField, string | null>;

export type Amendment = { id: string; entry_id: string; field: string; old_value: string | null; new_value: string | null;
  reason: string; amended_at: string; amended_by: string; author?: { full_name: string } | null };

/** The entry as it currently reads: latest amendment per field wins. Originals are never changed. */
export function effective(e: Entry, amendments: Amendment[]): Entry & { amendedFields: string[] } {
  const mine = amendments.filter((a) => a.entry_id === e.id).sort((a, b) => a.amended_at.localeCompare(b.amended_at));
  const out: any = { ...e, vitals: { ...(e.vitals ?? {}) }, amendedFields: [] as string[] };
  for (const a of mine) {
    if (JSON_FIELDS.includes(a.field)) { try { out[a.field] = JSON.parse(a.new_value ?? 'null'); } catch { /* keep */ } }
    else out[a.field] = a.new_value;
    if (!out.amendedFields.includes(a.field)) out.amendedFields.push(a.field);
  }
  return out;
}

export function vitalsLine(v: Record<string, string> | null | undefined, skip: string[] = []) {
  if (!v) return '';
  return VITALS.filter((x) => !skip.includes(x.k) && v[x.k] !== undefined && v[x.k] !== '').map((x) => `${x.label.replace(/ .*/, '')} ${v[x.k]}`).join(' · ');
}

export const statusLabel = (s: string) => STATUSES.find((x) => x.v === s)?.label ?? s;

// ---------------------------------------------------------------- Stage 5: structured wound, drains, intake/output
/** Fields stored as JSON; amendments carry them as JSON text. */
export const JSON_FIELDS = ['vitals', 'wound', 'drains', 'intake_output'];

export type Wound = { site?: string; status?: string; discharge?: string; dressing?: string; sutures?: string; note?: string };
export type Drain = { name: string; output_ml?: number | null; nature?: string; removed?: boolean };
export type IntakeOutput = { oral_ml?: number | null; iv_ml?: number | null; urine_ml?: number | null; ng_ml?: number | null; other_out_ml?: number | null };

export const WOUND_STATUS = [
  { v: 'healthy', label: 'Healthy' }, { v: 'soakage', label: 'Soakage' }, { v: 'erythema', label: 'Erythema' },
  { v: 'induration', label: 'Induration' }, { v: 'gaping', label: 'Gaping' }, { v: 'infected', label: 'Infected' },
  { v: 'not_inspected', label: 'Not inspected' },
] as const;
export const WOUND_DISCHARGE = [
  { v: 'none', label: 'None' }, { v: 'serous', label: 'Serous' }, { v: 'serosanguinous', label: 'Serosanguinous' },
  { v: 'blood', label: 'Blood' }, { v: 'purulent', label: 'Purulent' },
] as const;
export const DRESSING = [
  { v: 'intact', label: 'Dressing intact' }, { v: 'changed', label: 'Dressing changed' }, { v: 'opened', label: 'Wound opened' },
  { v: 'none', label: 'No dressing' },
] as const;
export const SUTURES = [
  { v: 'in_situ', label: 'Sutures in situ' }, { v: 'alternate_removed', label: 'Alternate sutures removed' },
  { v: 'removed', label: 'Sutures removed' },
] as const;
export const DRAIN_NATURE = [
  { v: 'serous', label: 'Serous' }, { v: 'serosanguinous', label: 'Serosanguinous' }, { v: 'haemorrhagic', label: 'Haemorrhagic' },
  { v: 'bilious', label: 'Bilious' }, { v: 'purulent', label: 'Purulent' }, { v: 'feculent', label: 'Feculent' },
  { v: 'chylous', label: 'Chylous' }, { v: 'nil', label: 'Nil' },
] as const;
export const IO_FIELDS = [
  { k: 'oral_ml', label: 'Oral in', side: 'in' }, { k: 'iv_ml', label: 'IV in', side: 'in' },
  { k: 'urine_ml', label: 'Urine out', side: 'out' }, { k: 'ng_ml', label: "Ryle's out", side: 'out' },
  { k: 'other_out_ml', label: 'Other out', side: 'out' },
] as const;

const lab = (list: readonly { v: string; label: string }[], v?: string) => (v ? list.find((x) => x.v === v)?.label ?? v : '');

export function woundLine(w: Wound | null | undefined) {
  if (!w) return '';
  return [w.site, lab(WOUND_STATUS, w.status), w.discharge && w.discharge !== 'none' ? `${lab(WOUND_DISCHARGE, w.discharge).toLowerCase()} discharge` : w.discharge === 'none' ? 'no discharge' : '',
    lab(DRESSING, w.dressing), lab(SUTURES, w.sutures), w.note].filter(Boolean).join(' · ');
}

export const drainTotal = (d: Drain[] | null | undefined) =>
  (d ?? []).reduce((s, x) => s + (typeof x.output_ml === 'number' ? x.output_ml : 0), 0);

export function drainsLine(d: Drain[] | null | undefined) {
  if (!d?.length) return '';
  return d.map((x) => `${x.name}: ${x.removed ? 'removed' : `${x.output_ml ?? '—'} ml${x.nature ? ` ${lab(DRAIN_NATURE, x.nature).toLowerCase()}` : ''}`}`).join(' · ');
}

/** Intake, output (including drains) and balance in ml; null when nothing was entered. */
export function ioTotals(io: IntakeOutput | null | undefined, drains?: Drain[] | null) {
  if (!io) return null;
  const n = (k: keyof IntakeOutput) => (typeof io[k] === 'number' ? (io[k] as number) : 0);
  const input = n('oral_ml') + n('iv_ml');
  const output = n('urine_ml') + n('ng_ml') + n('other_out_ml') + drainTotal(drains);
  return { input, output, balance: input - output };
}

export function ioLine(io: IntakeOutput | null | undefined, drains?: Drain[] | null) {
  const t = ioTotals(io, drains);
  if (!t || !io) return '';
  const parts = IO_FIELDS.filter((f) => typeof io[f.k] === 'number').map((f) => `${f.label} ${io[f.k]}`);
  return `${parts.join(' · ')} · In ${t.input} / Out ${t.output} · Balance ${t.balance > 0 ? '+' : ''}${t.balance} ml`;
}

/** SOAP order for showing and printing a note. */
export const SOAP = [
  { key: 'S', label: 'Subjective', fields: ['complaints'] },
  { key: 'O', label: 'Objective', fields: ['general_exam', 'systemic_exam', 'investigation_summary'] },
  { key: 'A', label: 'Assessment', fields: ['assessment'] },
  { key: 'P', label: 'Plan', fields: ['plan', 'current_treatment', 'consultant_instructions', 'discharge_plan'] },
] as const;
