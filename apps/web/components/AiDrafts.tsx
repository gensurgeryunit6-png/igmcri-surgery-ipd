'use client';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { useSession } from '@/lib/session';
import { supabase, friendlyError } from '@/lib/supabase';
import { useLive, must } from '@/lib/data';
import { fmtDateTime } from '@/lib/format';


type Draft = { id: string; patient_id: string | null; admission_id: string | null; kind: string; title: string; body: string;
  sections: Record<string, string> | null; status: 'draft' | 'accepted' | 'discarded'; final_text: string | null; discard_reason: string | null;
  created_at: string; reviewed_at: string | null; reviewer: { full_name: string } | null };
type Ref = { ref: string; patient_id: string; full_name: string; bed: string | null };

export const AI_KIND: Record<string, string> = {
  round_summary: 'Round summary', discharge_summary: 'Discharge summary', lab_comparison: 'Lab comparison',
  unit_summary: 'Unit summary', ot_summary: 'OT summary', other: 'Note',
};
const SECTION_LABEL: Record<string, string> = {
  diagnosis: 'Diagnosis', procedure: 'Procedure', presentation: 'Presentation', course: 'Hospital course', investigations: 'Investigations',
  condition: 'Condition at discharge', medications: 'Medications', advice: 'Advice', follow_up: 'Follow-up',
};

/** Claude works only with codes (P-XXXXXX); on screen the doctor sees the real name and bed. */
function useRefs(unitId?: string) {
  const q = useLive(async () => (await must(supabase.rpc('ai_patient_refs', { p_unit: unitId! }))) as Ref[], ['ai_drafts', 'admissions'], [unitId]);
  return useMemo(() => {
    const byRef = new Map<string, Ref>(), byId = new Map<string, Ref>();
    for (const r of q.data ?? []) { byRef.set(r.ref, r); byId.set(r.patient_id, r); }
    return { byRef, byId };
  }, [q.data]);
}
const showNames = (t: string, byRef: Map<string, Ref>) =>
  t.replace(/\bP-[0-9A-F]{6}\b/g, (m) => { const r = byRef.get(m); return r ? `${r.full_name}${r.bed ? ` (${r.bed})` : ''}` : m; });

/** Drafts written by Claude. Nothing here is part of the record until a doctor edits and accepts it. */
export function AiDrafts({ patientId, showDone = false }: { patientId?: string; showDone?: boolean }) {
  const s = useSession();
  const unitId = s.unit?.id;
  const [done, setDone] = useState(showDone);
  const q = useLive(async () => {
    let r = supabase.from('ai_drafts').select('id, patient_id, admission_id, kind, title, body, sections, status, final_text, discard_reason, created_at, reviewed_at, reviewer:staff!ai_drafts_reviewed_by_fkey(full_name)')
      .eq('unit_id', unitId!).order('created_at', { ascending: false }).limit(60);
    if (patientId) r = r.eq('patient_id', patientId);
    if (!done) r = r.eq('status', 'draft');
    return (await must(r)) as unknown as Draft[];
  }, ['ai_drafts'], [unitId, patientId, done]);
  const { byRef, byId } = useRefs(unitId);
  const list = q.data ?? [];
  if (patientId && !list.length && !done) return null;

  return (
    <div className="stack" style={{ gap: 10 }}>
      {patientId && <h3 style={{ margin: 0 }}>AI drafts</h3>}
      {!patientId && <p className="small muted" style={{ margin: 0 }}>Drafts written by Claude from de-identified data. Claude never sees names, UHID, IP numbers or phone numbers, and cannot change orders, notes, OT lists or discharges. Check each draft against the record, edit it, then accept or discard.</p>}
      {!list.length && <p className="muted">{done ? 'No AI drafts yet.' : 'No AI drafts waiting for review.'}</p>}
      {list.map((d) => <DraftCard key={d.id} d={d} who={d.patient_id ? byId.get(d.patient_id) : undefined} byRef={byRef} canReview={s.can('round.write')} canDischarge={s.can('ipd.discharge')} hidePatient={!!patientId} />)}
      <button className="ghost" style={{ alignSelf: 'flex-start' }} onClick={() => setDone(!done)}>{done ? 'Show only drafts to review' : 'Show reviewed drafts too'}</button>
    </div>
  );
}

function DraftCard({ d, who, byRef, canReview, canDischarge, hidePatient }: { d: Draft; who?: Ref; byRef: Map<string, Ref>; canReview: boolean; canDischarge: boolean; hidePatient: boolean }) {
  const [text, setText] = useState(() => showNames(d.final_text ?? d.body, byRef));
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const open = d.status === 'draft';
  const act = async (action: string) => {
    let reason: string | null = null;
    if (action === 'discard') { reason = prompt('Why discard this draft? (e.g. inaccurate, not needed)'); if (!reason) return; }
    if (action !== 'discard' && !confirm(action === 'accept_to_discharge'
      ? 'You have checked this draft. Copy its sections into the EMPTY fields of the discharge summary draft? Fields a doctor already wrote are kept. The summary still needs finalising by a doctor.'
      : 'You have checked this draft against the record and accept it as edited?')) return;
    setBusy(true); setErr('');
    const { error } = await supabase.rpc('review_ai_draft', { p_draft: d.id, p_action: action, p_final_text: action === 'discard' ? null : text, p_reason: reason });
    if (error) setErr(friendlyError(error));
    setBusy(false);
  };
  return (
    <div className="card stack" style={{ gap: 8, borderLeft: '4px solid #7c5cc4' }}>
      <div className="spread" style={{ alignItems: 'flex-start' }}>
        <div>
          <span className="badge" style={{ background: '#efe9fa', color: '#5b3fa3' }}>AI-generated draft · needs doctor verification</span>
          <div style={{ fontWeight: 600, marginTop: 4 }}>{showNames(d.title, byRef)}</div>
          <div className="small muted">{AI_KIND[d.kind] ?? d.kind} · {fmtDateTime(d.created_at)}
            {!hidePatient && d.patient_id && <> · <Link href={`/patient/?id=${d.patient_id}`}>{who?.full_name ?? 'patient'}{who?.bed ? ` (${who.bed})` : ''}</Link></>}</div>
        </div>
        {d.status === 'accepted' && <span className="badge ok">Accepted</span>}
        {d.status === 'discarded' && <span className="badge bad">Discarded</span>}
      </div>
      {editing && open
        ? <textarea rows={Math.min(18, Math.max(6, text.split('\n').length + 1))} value={text} onChange={(e) => setText(e.target.value)} />
        : <div style={{ whiteSpace: 'pre-wrap', fontSize: 14 }}>{text}</div>}
      {d.kind === 'discharge_summary' && d.sections && open && (
        <details><summary className="small">Sections for the discharge summary</summary>
          <dl className="small" style={{ margin: '6px 0 0' }}>{Object.entries(d.sections).map(([k, v]) => <div key={k}><dt style={{ fontWeight: 600 }}>{SECTION_LABEL[k] ?? k}</dt><dd style={{ margin: '0 0 6px', whiteSpace: 'pre-wrap' }}>{showNames(String(v), byRef)}</dd></div>)}</dl>
        </details>)}
      {d.status === 'discarded' && <div className="small muted">Reason: {d.discard_reason} · {d.reviewer?.full_name}</div>}
      {d.status === 'accepted' && <div className="small muted">Accepted by {d.reviewer?.full_name} · {d.reviewed_at && fmtDateTime(d.reviewed_at)}</div>}
      {err && <div className="msg err">{err}</div>}
      {open && canReview && (
        <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
          <button className="ghost" disabled={busy} onClick={() => setEditing(!editing)}>{editing ? 'Done editing' : 'Edit'}</button>
          <button className="teal" disabled={busy} onClick={() => act('accept')}>Accept</button>
          {d.kind === 'discharge_summary' && d.sections && d.admission_id && canDischarge &&
            <button disabled={busy} onClick={() => act('accept_to_discharge')}>Accept → discharge summary</button>}
          <button className="ghost" disabled={busy} onClick={() => act('discard')}>Discard</button>
        </div>)}
      {open && !canReview && <div className="small muted">A PG or faculty member reviews AI drafts.</div>}
    </div>
  );
}
