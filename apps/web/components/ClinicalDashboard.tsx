'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useSession } from '@/lib/session';
import { supabase, friendlyError } from '@/lib/supabase';
import { useLive, must } from '@/lib/data';
import { fmtDateTime } from '@/lib/format';
import { vitalsLine } from '@/lib/rounds';
import { useOrders, OrderList, AddOrders, PreopOrders } from './Orders';
import { Assessments } from './Assessment';
import { Consults } from './Consults';
import { Diagnoses } from './Diagnoses';

type Note = { id: string; chief_complaints: string | null; treatment_history: string | null; vitals: Record<string, string>; local_exam: string | null;
  peripheral_pulses: string | null; created_at: string; author: { full_name: string } | null };
type Info = { bed: string | null; ward: string | null; diagnosis: string | null; postop_day: number | null; ip_number: string; admitted_at: string;
  pg_name: string | null; intern_name: string | null; consultant_name: string | null };

const FIELDS: { k: 'chief_complaints' | 'treatment_history' | 'local_exam' | 'peripheral_pulses'; label: string; ph: string }[] = [
  { k: 'chief_complaints', label: 'Chief complaints', ph: 'e.g. Pain right iliac fossa × 2 days, vomiting × 1 day' },
  { k: 'treatment_history', label: 'Treatment history', ph: 'Treatment taken so far, previous surgeries, current medicines' },
  { k: 'local_exam', label: 'Local examination (L/E)', ph: 'e.g. Tenderness and guarding RIF, no mass' },
  { k: 'peripheral_pulses', label: 'Peripheral pulses', ph: 'e.g. Femoral, popliteal, DP, PT palpable bilaterally' },
];

/** Individual patient view for an admitted patient: clinical details, assessment, photograph,
 *  quick actions (Add orders, Pre-op orders, History & exam) and pending orders on top. */
export function ClinicalDashboard({ patientId, comorbidities, admissionId, plannedProcedure, onPhotos, onLabs }: {
  patientId: string; comorbidities: string[]; admissionId: string; plannedProcedure: string | null; onPhotos: () => void; onLabs: () => void;
}) {
  const s = useSession();
  const [panel, setPanel] = useState<'' | 'orders' | 'preop' | 'exam' | 'edit' | 'diagnosis'>('');
  const [showHistory, setShowHistory] = useState(false);
  const [showNotes, setShowNotes] = useState(false);
  const orders = useOrders(admissionId);
  const live = useLive(async () => {
    const [notes, info, round, photo, latestA] = await Promise.all([
      must(supabase.from('clinical_notes').select('*, author:staff!clinical_notes_created_by_fkey(full_name)').eq('admission_id', admissionId).order('created_at', { ascending: false })),
      must(supabase.from('v_inpatients').select('bed, ward, diagnosis, postop_day, ip_number, admitted_at, pg_name, intern_name, consultant_name').eq('admission_id', admissionId).maybeSingle()),
      must(supabase.from('ward_round_entries').select('vitals, round_at').eq('admission_id', admissionId).order('round_at', { ascending: false }).limit(1).maybeSingle()),
      must(supabase.from('documents').select('storage_path, caption, created_at').eq('patient_id', patientId).eq('kind', 'photo').order('created_at', { ascending: false }).limit(1).maybeSingle()),
      must(supabase.from('v_assessments_current').select('template_name, created_at, author_name').eq('admission_id', admissionId).order('created_at', { ascending: false }).limit(1).maybeSingle()),
    ]);
    const ph = photo as { storage_path: string; caption: string | null; created_at: string } | null;
    const url = ph ? (await supabase.storage.from('clinical-files').createSignedUrl(ph.storage_path, 3600)).data?.signedUrl ?? null : null;
    return { notes: notes as Note[], info: info as Info | null, round: round as { vitals: Record<string, string>; round_at: string } | null,
      photo: ph ? { ...ph, url } : null, assess: latestA as { template_name: string; created_at: string; author_name: string } | null };
  }, ['clinical_notes', 'ward_round_entries', 'clinical_assessments'], [admissionId, patientId]);

  const d = live.data;
  const cur = d?.notes[0];
  const active = (orders.data ?? []).filter((o) => o.status === 'active');
  const overdue = active.filter((o) => o.overdue).length;
  const vit = d?.round?.vitals && Object.keys(d.round.vitals).length ? { v: d.round.vitals, when: `round ${fmtDateTime(d.round.round_at)}` }
    : cur && Object.keys(cur.vitals ?? {}).length ? { v: cur.vitals, when: `admission ${fmtDateTime(cur.created_at)}` } : null;

  if (panel === 'orders') return <AddOrders admissionId={admissionId} onCancel={() => setPanel('')} onDone={() => { setPanel(''); orders.reload(); }} />;
  if (panel === 'preop') return <PreopOrders admissionId={admissionId} patientId={patientId} plannedProcedure={plannedProcedure} orders={orders.data ?? []} onCancel={() => setPanel('')} onDone={() => { setPanel(''); orders.reload(); }} />;
  if (panel === 'exam') return <><button className="ghost" onClick={() => setPanel('')}>← Back to dashboard</button><Assessments admissionId={admissionId} diagnosis={d?.info?.diagnosis} active /></>;
  if (panel === 'diagnosis') return <><button className="ghost" onClick={() => { setPanel(''); live.reload(); }}>← Back to dashboard</button><Diagnoses admissionId={admissionId} onChanged={live.reload} /></>;
  if (panel === 'edit') return <EditNote admissionId={admissionId} cur={cur} onDone={() => { setPanel(''); live.reload(); }} />;

  return (
    <div className="stack">
      <div className="card" style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
        <button className="ghost" onClick={onPhotos} style={{ width: 84, height: 84, padding: 0, flex: 'none', overflow: 'hidden', borderRadius: 10, display: 'flex', alignItems: 'center', justifyContent: 'center' }} aria-label="Patient photographs">
          {d?.photo?.url ? <img src={d.photo.url} alt="Latest clinical photograph" style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : <span className="small muted" style={{ fontWeight: 500 }}>+ Photo</span>}
        </button>
        <div style={{ minWidth: 0 }}>
          <div className="row" style={{ gap: 6 }}>
            {d?.info?.bed && <span className="badge navy">{d.info.bed}</span>}
            {d?.info?.postop_day != null && <span className="badge teal">POD {d.info.postop_day}</span>}
            <span className="small muted">IP {d?.info?.ip_number}</span>
          </div>
          <div style={{ fontWeight: 700, color: 'var(--navy)', marginTop: 4 }}>{d?.info?.diagnosis ?? 'No diagnosis yet'}</div>
          {plannedProcedure && <div className="small">Planned: <b>{plannedProcedure}</b></div>}
          <div className="small muted">{[d?.info?.consultant_name, d?.info?.pg_name && `PG ${d.info.pg_name}`, d?.info?.intern_name && `Intern ${d.info.intern_name}`].filter(Boolean).join(' · ')}</div>
        </div>
      </div>

      <div className="grid g2" style={{ gap: 8 }}>
        {s.can('ipd.write') && <button className="teal" style={{ padding: 14 }} onClick={() => setPanel('orders')}>+ Add orders</button>}
        {s.can('ipd.write') && <button style={{ padding: 14 }} onClick={() => setPanel('preop')}>Pre-op orders</button>}
        {s.can('ipd.write') && <button style={{ padding: 14 }} onClick={() => setPanel('diagnosis')}>+ Add diagnosis</button>}
        <button className="ghost" style={{ padding: 14 }} onClick={() => setPanel('exam')}>History & exam</button>
        {s.can('round.write') && <Link className="btn ghost" style={{ padding: 14 }} href={`/round/?a=${admissionId}`}>Write round</Link>}
        <button className="ghost" style={{ padding: 14 }} onClick={onLabs}>📷 Lab report → values</button>
      </div>

      <div className="card stack" style={{ gap: 8, borderColor: overdue ? 'var(--bad)' : undefined }}>
        <div className="spread">
          <h3 style={{ margin: 0 }}>Pending orders · {active.length}{overdue ? <span className="badge bad" style={{ marginLeft: 6 }}>{overdue} overdue</span> : null}</h3>
          <button className="ghost" style={{ padding: '4px 10px' }} onClick={() => setShowHistory(!showHistory)}>{showHistory ? 'Active only' : 'Order history'}</button>
        </div>
        <OrderList orders={orders.data ?? []} mode={showHistory ? 'history' : 'active'} onChanged={orders.reload} />
      </div>

      <Consults admissionId={admissionId} />

      <div className="card stack" style={{ gap: 8 }}>
        <div className="spread"><h3 style={{ margin: 0 }}>Clinical details</h3>
          {s.can('round.write') && <button className="ghost" style={{ padding: '4px 10px' }} onClick={() => setPanel('edit')}>{cur ? 'Update' : 'Add'}</button>}</div>
        <Row label="Chief complaints" v={cur?.chief_complaints} />
        <Row label="Comorbidities" v={comorbidities.length ? comorbidities.join(', ') : null} />
        <Row label="Treatment history" v={cur?.treatment_history} />
      </div>

      <div className="card stack" style={{ gap: 8 }}>
        <h3 style={{ margin: 0 }}>Clinical assessment</h3>
        <Row label="Vitals" v={vit ? `${vitalsLine(vit.v)}` : null} sub={vit ? `from ${vit.when}` : undefined} />
        <Row label="Local examination (L/E)" v={cur?.local_exam} />
        <Row label="Peripheral pulses" v={cur?.peripheral_pulses} />
        {d?.assess && <div className="small">History & exam: <a href="#" onClick={(e) => { e.preventDefault(); setPanel('exam'); }}>{d.assess.template_name}</a> <span className="muted">· {fmtDateTime(d.assess.created_at)} · {d.assess.author_name}</span></div>}
        {cur && <div className="small muted">Last updated {fmtDateTime(cur.created_at)} by {cur.author?.full_name}{(d?.notes.length ?? 0) > 1 && <> · <a href="#" onClick={(e) => { e.preventDefault(); setShowNotes(!showNotes); }}>{showNotes ? 'hide' : `${d!.notes.length - 1} earlier version(s)`}</a></>}</div>}
        {showNotes && d?.notes.slice(1).map((n) => (
          <details key={n.id}><summary className="small">{fmtDateTime(n.created_at)} · {n.author?.full_name}</summary>
            <div className="small" style={{ whiteSpace: 'pre-line' }}>{FIELDS.map((f) => n[f.k] ? `${f.label}: ${n[f.k]}` : '').filter(Boolean).join('\n')}{vitalsLine(n.vitals) ? `\nVitals: ${vitalsLine(n.vitals)}` : ''}</div></details>
        ))}
      </div>

      <div className="card spread">
        <span><b>Documentation</b><span className="small muted"> · {d?.photo ? `latest photo ${fmtDateTime(d.photo.created_at)}` : 'no photograph yet'}</span></span>
        <button className="ghost" style={{ padding: '6px 12px' }} onClick={onPhotos}>Photos</button>
      </div>
      {live.error && <div className="msg err">{live.error}</div>}
    </div>
  );
}

function Row({ label, v, sub }: { label: string; v?: string | null; sub?: string }) {
  return <div><div className="small muted">{label}</div><div style={{ whiteSpace: 'pre-line' }}>{v?.trim() ? v : <span className="muted small">Not recorded</span>}{sub && <span className="small muted"> · {sub}</span>}</div></div>;
}

function EditNote({ admissionId, cur, onDone }: { admissionId: string; cur?: Note; onDone: () => void }) {
  const [f, setF] = useState({ chief_complaints: cur?.chief_complaints ?? '', treatment_history: cur?.treatment_history ?? '', local_exam: cur?.local_exam ?? '', peripheral_pulses: cur?.peripheral_pulses ?? '' });
  const [v, setV] = useState<Record<string, string>>(cur?.vitals ?? {});
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  useEffect(() => { setErr(''); }, [f]);
  const save = async () => {
    setBusy(true);
    const vitals = Object.fromEntries(Object.entries(v).filter(([, x]) => x?.trim()));
    const { error } = await supabase.from('clinical_notes').insert({ admission_id: admissionId, ...Object.fromEntries(Object.entries(f).map(([k, x]) => [k, x.trim() || null])), vitals });
    setBusy(false);
    if (error) setErr(friendlyError(error)); else onDone();
  };
  return (
    <div className="card stack">
      <h3 style={{ margin: 0 }}>Clinical details and assessment</h3>
      {FIELDS.map((x) => <div key={x.k} className="field"><label>{x.label}</label><textarea value={f[x.k]} placeholder={x.ph} onChange={(e) => setF({ ...f, [x.k]: e.target.value })} /></div>)}
      <div className="field"><label>Vitals at admission (later vitals come from ward rounds)</label>
        <div className="grid g3">{[['pulse', 'Pulse'], ['bp', 'BP'], ['temp', 'Temp °F'], ['rr', 'RR'], ['spo2', 'SpO₂ %']].map(([k, l]) =>
          <input key={k} inputMode={k === 'bp' ? 'text' : 'decimal'} placeholder={l} value={v[k] ?? ''} onChange={(e) => setV({ ...v, [k]: e.target.value })} />)}</div></div>
      {err && <div className="msg err">{err}</div>}
      <div className="row"><button className="teal" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save'}</button><button className="ghost" onClick={onDone}>Cancel</button></div>
      <p className="small muted" style={{ margin: 0 }}>Each save is kept as a version with your name and the time.</p>
    </div>
  );
}
