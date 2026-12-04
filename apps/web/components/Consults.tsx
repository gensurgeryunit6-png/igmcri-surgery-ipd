'use client';
import { useState, type FormEvent } from 'react';
import { useSession } from '@/lib/session';
import { supabase, friendlyError } from '@/lib/supabase';
import { useLive, must } from '@/lib/data';
import { fmtDateTime, nowLocalInput, istInputToIso } from '@/lib/format';

export type Consult = {
  id: string; admission_id: string; specialty: string; reason: string; urgency: string; status: string;
  requested_at: string; requested_by_name: string | null; seen_at: string | null; opinion: string | null;
  recorded_by_name: string | null; cancel_reason: string | null; cancelled_by_name: string | null;
  follow_up_of: string | null; delayed: boolean;
};

const SPECIALTIES = ['Medicine', 'Cardiology', 'Anaesthesia (PAC)', 'Pulmonology', 'Nephrology', 'Endocrinology', 'Neurology',
  'Obstetrics & Gynaecology', 'Orthopaedics', 'Urology', 'Gastroenterology', 'Psychiatry', 'Dermatology', 'ENT', 'Ophthalmology',
  'Paediatrics', 'Radiology', 'Pathology', 'Physiotherapy', 'Dietetics'];
const URGENCY: Record<string, { label: string; tone: string }> = {
  routine: { label: 'Routine', tone: '' }, urgent: { label: 'Urgent', tone: 'warn' }, emergency: { label: 'Emergency', tone: 'bad' },
};

/** Specialist opinions for one admission: request, record the opinion (then locked), cancel with a reason. */
export function Consults({ admissionId, title = 'Opinions from other specialties' }: { admissionId: string; title?: string }) {
  const s = useSession();
  const canWrite = s.can('round.write');
  const { data, error, reload } = useLive(
    () => must(supabase.from('v_consultations').select('*').eq('admission_id', admissionId).order('requested_at', { ascending: false })) as Promise<Consult[]>,
    ['consultations'], [admissionId]);
  const [asking, setAsking] = useState<null | { followUp?: Consult }>(null);
  const list = data ?? [];
  const awaited = list.filter((c) => c.status === 'requested');
  const rest = list.filter((c) => c.status !== 'requested');

  return (
    <div className="card stack" style={{ gap: 8, padding: 12 }}>
      <div className="spread">
        <h2 style={{ margin: 0, fontSize: 16 }}>{title}</h2>
        {awaited.length > 0 && <span className="badge warn">{awaited.length} awaited</span>}
      </div>
      {error && <div className="msg err">{error}</div>}
      {list.length === 0 && !asking && <div className="small muted">No opinions requested.</div>}
      {[...awaited, ...rest].map((c) => <ConsultRow key={c.id} c={c} canWrite={canWrite} onChange={reload}
        onFollowUp={() => setAsking({ followUp: c })} />)}
      {canWrite && (asking
        ? <RequestForm admissionId={admissionId} followUp={asking.followUp} onDone={() => { setAsking(null); reload(); }} />
        : <button type="button" className="ghost" onClick={() => setAsking({})}>Request an opinion</button>)}
    </div>
  );
}

function ConsultRow({ c, canWrite, onChange, onFollowUp }: { c: Consult; canWrite: boolean; onChange: () => void; onFollowUp: () => void }) {
  const [mode, setMode] = useState<'' | 'record' | 'cancel'>('');
  const [text, setText] = useState('');
  const [seenAt, setSeenAt] = useState(nowLocalInput());
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const u = URGENCY[c.urgency] ?? URGENCY.routine;

  const submit = async (ev: FormEvent) => {
    ev.preventDefault(); setBusy(true); setErr('');
    const { error } = mode === 'record'
      ? await supabase.rpc('record_consultation', { p_id: c.id, p_opinion: text.trim(), p_seen_at: istInputToIso(seenAt) })
      : await supabase.rpc('cancel_consultation', { p_id: c.id, p_reason: text.trim() });
    setBusy(false);
    if (error) setErr(friendlyError(error)); else { setMode(''); setText(''); onChange(); }
  };

  return (
    <div style={{ borderTop: '1px solid var(--line)', paddingTop: 8 }} className="stack small">
      <div className="spread" style={{ gap: 6 }}>
        <b>{c.specialty}{c.follow_up_of ? ' · follow-up' : ''}</b>
        <span className="row" style={{ gap: 4 }}>
          {c.urgency !== 'routine' && <span className={`badge ${u.tone}`}>{u.label}</span>}
          {c.status === 'requested' && <span className={`badge ${c.delayed ? 'bad' : 'warn'}`}>{c.delayed ? 'Awaited, delayed' : 'Awaited'}</span>}
          {c.status === 'seen' && <span className="badge ok">Seen</span>}
          {c.status === 'cancelled' && <span className="badge">Cancelled</span>}
        </span>
      </div>
      <div><span className="muted">Asked for:</span> {c.reason}</div>
      <div className="muted">Requested {fmtDateTime(c.requested_at)} by {c.requested_by_name ?? '—'}</div>
      {c.status === 'seen' && <>
        <div style={{ whiteSpace: 'pre-wrap', background: '#f4faf8', borderRadius: 6, padding: '6px 8px' }}>{c.opinion}</div>
        <div className="muted">Seen {fmtDateTime(c.seen_at)} · recorded by {c.recorded_by_name ?? '—'}</div>
      </>}
      {c.status === 'cancelled' && <div className="muted">Cancelled by {c.cancelled_by_name ?? '—'}: {c.cancel_reason}</div>}
      {canWrite && !mode && (
        <div className="row" style={{ gap: 6 }}>
          {c.status === 'requested' && <>
            <button type="button" className="teal" style={{ padding: '5px 12px' }} onClick={() => { setMode('record'); setText(''); }}>Record opinion</button>
            <button type="button" className="ghost" style={{ padding: '5px 12px' }} onClick={() => { setMode('cancel'); setText(''); }}>Cancel request</button>
          </>}
          {c.status === 'seen' && <button type="button" className="ghost" style={{ padding: '5px 12px' }} onClick={onFollowUp}>Ask again</button>}
        </div>
      )}
      {mode && (
        <form className="stack" onSubmit={submit} style={{ gap: 6 }}>
          <textarea required autoFocus value={text} onChange={(e) => setText(e.target.value)}
            placeholder={mode === 'record' ? 'Opinion as written by the specialist' : 'Why the opinion is no longer needed'} style={{ minHeight: mode === 'record' ? 80 : 44 }} />
          {mode === 'record' && <label className="small" style={{ margin: 0 }}>Seen at
            <input type="datetime-local" value={seenAt} onChange={(e) => setSeenAt(e.target.value)} style={{ marginTop: 3 }} /></label>}
          {mode === 'record' && <div className="muted">Once saved, the opinion cannot be edited. A later review is added as a follow-up.</div>}
          {err && <div className="msg err">{err}</div>}
          <div className="row"><button disabled={busy}>{busy ? 'Saving…' : mode === 'record' ? 'Save opinion' : 'Cancel request'}</button>
            <button type="button" className="ghost" onClick={() => setMode('')}>Back</button></div>
        </form>
      )}
    </div>
  );
}

function RequestForm({ admissionId, followUp, onDone }: { admissionId: string; followUp?: Consult; onDone: () => void }) {
  const [specialty, setSpecialty] = useState(followUp?.specialty ?? '');
  const [reason, setReason] = useState('');
  const [urgency, setUrgency] = useState('routine');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (ev: FormEvent) => {
    ev.preventDefault(); setBusy(true); setErr('');
    const { error } = await supabase.rpc('request_consultation', { p_admission: admissionId, p_specialty: specialty.trim(),
      p_reason: reason.trim(), p_urgency: urgency, p_follow_up_of: followUp?.id ?? null });
    setBusy(false);
    if (error) setErr(friendlyError(error)); else onDone();
  };
  return (
    <form className="stack" onSubmit={submit} style={{ gap: 6, background: '#fafbfc', border: '1px solid var(--line)', borderRadius: 8, padding: 10 }}>
      <div className="small muted" style={{ fontWeight: 600 }}>{followUp ? `Follow-up opinion from ${followUp.specialty}` : 'Request an opinion'}</div>
      <input required list="consult-specialties" value={specialty} onChange={(e) => setSpecialty(e.target.value)} placeholder="Specialty" />
      <datalist id="consult-specialties">{SPECIALTIES.map((x) => <option key={x} value={x} />)}</datalist>
      <textarea required value={reason} onChange={(e) => setReason(e.target.value)} placeholder="What you want them to see, e.g. pre-op fitness, sugar control" style={{ minHeight: 54 }} />
      <div className="row" style={{ gap: 6 }}>
        {Object.entries(URGENCY).map(([k, v]) => (
          <button type="button" key={k} className={urgency === k ? '' : 'ghost'} aria-pressed={urgency === k}
            style={{ padding: '6px 12px' }} onClick={() => setUrgency(k)}>{v.label}</button>
        ))}
      </div>
      {err && <div className="msg err">{err}</div>}
      <div className="row"><button disabled={busy}>{busy ? 'Saving…' : 'Request'}</button>
        <button type="button" className="ghost" onClick={onDone}>Cancel</button></div>
    </form>
  );
}
