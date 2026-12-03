'use client';
import { useCallback, useEffect, useState } from 'react';
import { useSession } from '@/lib/session';
import { supabase, friendlyError } from '@/lib/supabase';
import { fmtDate, fmtDateTime } from '@/lib/format';
import type { Check } from '@/lib/clinical';

/** Shrink a phone photo before upload (same as the Photos screen). */
async function shrink(file: File): Promise<Blob> {
  if (!file.type.startsWith('image/')) return file;
  const img = await createImageBitmap(file);
  const k = Math.min(1, 1600 / Math.max(img.width, img.height));
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
  return await new Promise((res) => c.toBlob((b) => res(b ?? file), 'image/jpeg', 0.85));
}

/** Upload a photo or PDF to the patient's private files; returns the document id. */
export async function uploadClinicalFile(unitId: string, patientId: string, admissionId: string | null, file: File, caption: string) {
  const blob = await shrink(file);
  const pdf = blob.type === 'application/pdf';
  const path = `${unitId}/${patientId}/${crypto.randomUUID()}.${pdf ? 'pdf' : 'jpg'}`;
  const up = await supabase.storage.from('clinical-files').upload(path, blob, { contentType: blob.type || 'image/jpeg' });
  if (up.error) throw up.error;
  const ins = await supabase.from('documents').insert({ patient_id: patientId, admission_id: admissionId, unit_id: unitId,
    kind: pdf ? 'report' : 'photo', storage_path: path, caption: caption || null }).select('id').single();
  if (ins.error) throw ins.error;
  return ins.data.id as string;
}

export function useChecks(bookingId: string, kind: 'investigation' | 'minor') {
  const [rows, setRows] = useState<Check[]>([]);
  const load = useCallback(async () => {
    const { data } = await supabase.from('booking_checks').select('*').eq('booking_id', bookingId).eq('kind', kind).order('sort_order');
    let list = (data as Check[]) ?? [];
    if (!list.length) {
      await supabase.rpc('ensure_booking_checks', { p_booking: bookingId, p_kind: kind });
      const again = await supabase.from('booking_checks').select('*').eq('booking_id', bookingId).eq('kind', kind).order('sort_order');
      list = (again.data as Check[]) ?? [];
    }
    setRows(list);
  }, [bookingId, kind]);
  useEffect(() => { load(); }, [load]);
  return { rows, load };
}

/** Checklist with Done / Pending, date, result or remarks, attached report, and who did it.
 *  Major OT: Hb … CECT (investigations). Minor OT: consent, dressing, TT … comorbidities. */
export function BookingChecklist({ bookingId, kind, patientId, admissionId, onChange, compact }: {
  bookingId: string; kind: 'investigation' | 'minor'; patientId: string; admissionId: string | null; onChange?: () => void; compact?: boolean;
}) {
  const s = useSession();
  const can = s.can('ot.prepare');
  const { rows, load } = useChecks(bookingId, kind);
  const [open, setOpen] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const required = rows.filter((r) => r.required);
  const done = required.filter((r) => r.status === 'done').length;

  const save = async (r: Check, status: 'done' | 'pending', f: { date: string; result: string; remarks: string; file: File | null }) => {
    setErr('');
    try {
      const doc = f.file ? await uploadClinicalFile(s.unit!.id, patientId, admissionId, f.file, `${r.label}${f.result ? ` · ${f.result}` : ''}`) : null;
      const { error } = await supabase.rpc('set_booking_check', { p_check: r.id, p_status: status, p_date: f.date || null, p_result: f.result, p_remarks: f.remarks, p_document: doc });
      if (error) throw error;
      setOpen(null); await load(); onChange?.();
    } catch (e) { setErr(friendlyError(e)); }
  };
  const quick = async (r: Check, status: 'done' | 'pending') => save(r, status, { date: '', result: r.result ?? '', remarks: r.remarks ?? '', file: null });
  const openDoc = async (id: string) => {
    const { data } = await supabase.from('documents').select('storage_path').eq('id', id).single();
    if (data) { const u = await supabase.storage.from('clinical-files').createSignedUrl(data.storage_path, 600); if (u.data) window.open(u.data.signedUrl, '_blank'); }
  };

  let grp = '';
  return (
    <div className="stack" style={{ gap: 6 }}>
      <div className="spread">
        <b className="small">{kind === 'investigation' ? 'Pre-op investigations' : 'Pre-op checklist'}</b>
        <span className={`badge ${done === required.length && required.length ? 'ok' : 'warn'}`}>{done}/{required.length} {done === required.length && required.length ? 'complete' : 'done'}</span>
      </div>
      {err && <div className="msg err">{err}</div>}
      {rows.map((r) => {
        const head = r.grp && r.grp !== grp ? (grp = r.grp) : null;
        return (
          <div key={r.id}>
            {head && !compact && <div className="small muted" style={{ marginTop: 6, fontWeight: 700 }}>{head}{head === 'Special' ? ' (when needed)' : ''}</div>}
            <div className="spread" style={{ borderBottom: '1px solid #edf0f4', padding: '6px 0', gap: 6 }}>
              <button type="button" className="ghost" onClick={() => setOpen(open === r.id ? null : r.id)} style={{ border: 0, padding: 0, textAlign: 'left', fontWeight: 600, flex: 1, minWidth: 0, background: 'transparent' }}>
                <span style={{ color: r.status === 'done' ? 'var(--ok)' : r.required ? 'var(--warn)' : 'var(--muted)' }}>{r.status === 'done' ? '✓' : '○'}</span> {r.label}
                {(r.result || r.done_on) && <span className="small muted" style={{ fontWeight: 400 }}> · {[r.result, r.done_on && fmtDate(r.done_on)].filter(Boolean).join(' · ')}</span>}
                {r.status === 'done' && r.done_by_name && <span className="small muted" style={{ fontWeight: 400, display: 'block' }}>{r.done_by_name} · {fmtDateTime(r.done_at)}{r.remarks ? ` · ${r.remarks}` : ''}</span>}
              </button>
              {r.document_id && <button type="button" className="ghost" style={{ padding: '3px 8px' }} onClick={() => openDoc(r.document_id!)}>Report</button>}
              {can && (r.status === 'done'
                ? <button type="button" className="ghost" style={{ padding: '4px 10px' }} onClick={() => quick(r, 'pending')}>Pending</button>
                : <button type="button" className="teal" style={{ padding: '4px 10px' }} onClick={() => (kind === 'investigation' || r.item === 'tt' ? setOpen(r.id) : quick(r, 'done'))}>Done</button>)}
            </div>
            {open === r.id && can && <CheckForm r={r} kind={kind} onSave={(st, f) => save(r, st, f)} onCancel={() => setOpen(null)} />}
          </div>
        );
      })}
    </div>
  );
}

function CheckForm({ r, kind, onSave, onCancel }: { r: Check; kind: string; onSave: (s: 'done' | 'pending', f: { date: string; result: string; remarks: string; file: File | null }) => void; onCancel: () => void }) {
  const [f, setF] = useState({ date: r.done_on ?? new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }), result: r.result ?? '', remarks: r.remarks ?? '', file: null as File | null });
  const [busy, setBusy] = useState(false);
  return (
    <div className="stack" style={{ gap: 6, padding: '8px 0 10px' }}>
      <div className="grid g2">
        <div className="field"><label>{r.item === 'tt' ? 'Date TT given' : 'Date'}</label><input type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></div>
        {kind === 'investigation' && <div className="field"><label>Result</label><input value={f.result} onChange={(e) => setF({ ...f, result: e.target.value })} placeholder={r.item === 'hb' ? 'e.g. 11.2 g/dL' : r.item === 'viral' ? 'e.g. NR' : 'Result'} /></div>}
      </div>
      <input value={f.remarks} onChange={(e) => setF({ ...f, remarks: e.target.value })} placeholder={r.item === 'tt' ? 'e.g. Previous TT within 5 years' : 'Remarks (optional)'} />
      {kind === 'investigation' && <div className="field"><label>Attach report or photo (optional)</label><input type="file" accept="image/*,application/pdf" capture="environment" onChange={(e) => setF({ ...f, file: e.target.files?.[0] ?? null })} /></div>}
      <div className="row" style={{ gap: 6 }}>
        <button disabled={busy} onClick={async () => { setBusy(true); await onSave('done', f); setBusy(false); }}>{busy ? 'Saving…' : 'Save as done'}</button>
        {r.status === 'pending' && kind === 'investigation' && <button className="ghost" disabled={busy} onClick={() => onSave('pending', f)}>Save note, keep pending</button>}
        <button className="ghost" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

const FIELD_LABEL: Record<string, string> = {
  status: 'Status', status_reason: 'Reason', planned_date: 'Planned date', planned_time: 'Time', planned_procedure: 'Procedure', diagnosis: 'Diagnosis',
  priority: 'Priority', anaesthesia_plan: 'Anaesthesia', list_type: 'List', endo_type: 'Procedure type', indication: 'Indication',
  responsible_pg_person_id: 'Assigned PG', pac_status: 'PAC', physician_status: 'Physician fitness', consent_status: 'Consent', blood_status: 'Blood',
  investigations_ok: 'Investigations complete', investigations_pending: 'Investigations pending', site_of_lesion: 'Site', completed_on: 'Done on',
  contact_status: 'Call status', laterality: 'Side', day_order: 'List order', notes: 'Remarks',
};
const show = (v: unknown) => (v === null || v === undefined || v === '' ? '—' : v === true ? 'Yes' : v === false ? 'No' : String(v).replace(/_/g, ' '));

/** Every change to a booking: who, when, what changed. */
export function BookingHistory({ bookingId }: { bookingId: string }) {
  const [rows, setRows] = useState<{ at: string; actor: string; action: string; changes: Record<string, [unknown, unknown]> }[] | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    supabase.rpc('booking_history', { p_booking: bookingId }).then(({ data }) => setRows((data as typeof rows) ?? []));
  }, [open, bookingId]);
  return (
    <div className="card stack" style={{ gap: 6 }}>
      <div className="spread"><h3 style={{ margin: 0 }}>History of changes</h3><button className="ghost" style={{ padding: '4px 10px' }} onClick={() => setOpen(!open)}>{open ? 'Hide' : 'Show'}</button></div>
      {open && !rows && <p className="muted small">Loading…</p>}
      {open && rows?.map((r, i) => {
        const ch = Object.entries(r.changes ?? {}).filter(([k]) => FIELD_LABEL[k]);
        if (r.action === 'UPDATE' && !ch.length) return null;
        return (
          <div key={i} className="small" style={{ borderBottom: '1px solid #edf0f4', paddingBottom: 4 }}>
            <b>{r.action === 'INSERT' ? 'Booked' : r.action === 'DELETE' ? 'Removed' : 'Changed'}</b> · {fmtDateTime(r.at)} · {r.actor}
            {ch.map(([k, [a, b]]) => <div key={k} className="muted">{FIELD_LABEL[k]}: {show(a)} → <b style={{ color: 'var(--ink)' }}>{show(b)}</b></div>)}
          </div>
        );
      })}
    </div>
  );
}
