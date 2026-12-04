'use client';
import { Suspense, useCallback, useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useSession } from '@/lib/session';
import { supabase, friendlyError } from '@/lib/supabase';
import { fmtDateTime } from '@/lib/format';
import type { Inpatient } from '@/lib/data';
import { StatusBadge } from '@/components/ui';
import { Consults } from '@/components/Consults';
import { STATUSES, ROUND_TYPES, TEXT_FIELDS, VITALS, SOAP, JSON_FIELDS, WOUND_STATUS, WOUND_DISCHARGE, DRESSING, SUTURES, DRAIN_NATURE, IO_FIELDS,
  effective, vitalsLine, statusLabel, woundLine, drainsLine, ioLine, ioTotals, drainTotal,
  type Entry, type Amendment, type TextField, type Wound, type Drain, type IntakeOutput } from '@/lib/rounds';

type Task = { id: string; kind: string; description: string; created_at: string };
type Flags = { priority_flag: boolean; priority_reason: string | null; priority_set_at: string | null; priority_set_by_name: string | null };

export default function RoundPage() { return <Suspense><RoundView /></Suspense>; }

function RoundView() {
  const params = useSearchParams();
  const admissionId = params.get('a') ?? '';
  const wardId = params.get('ward') ?? '';
  const router = useRouter();
  const s = useSession();

  const [pt, setPt] = useState<Inpatient | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [amends, setAmends] = useState<Amendment[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [nextId, setNextId] = useState<string | null>(null);
  const [flags, setFlags] = useState<Flags | null>(null);
  const [showOlder, setShowOlder] = useState(false);
  const [err, setErr] = useState('');
  const [saved, setSaved] = useState('');

  const load = useCallback(async () => {
    const p = await supabase.from('v_inpatients').select('*').eq('admission_id', admissionId).maybeSingle();
    if (p.error) { setErr(friendlyError(p.error)); return; }
    setPt(p.data as Inpatient);
    const e = await supabase.from('ward_round_entries')
      .select('*, author:staff!ward_round_entries_entered_by_fkey(full_name), verifier:staff!ward_round_entries_verified_by_fkey(full_name)')
      .eq('admission_id', admissionId).order('round_at', { ascending: false });
    const list = (e.data as Entry[]) ?? [];
    setEntries(list);
    const ids = list.map((x) => x.id);
    const a = ids.length ? await supabase.from('ward_round_amendments')
      .select('*, author:staff!ward_round_amendments_amended_by_fkey(full_name)').in('entry_id', ids) : { data: [] };
    setAmends((a.data as Amendment[]) ?? []);
    const t = await supabase.from('care_tasks').select('id, kind, description, created_at').eq('admission_id', admissionId).in('status', ['open', 'in_progress']).order('created_at');
    setTasks((t.data as Task[]) ?? []);
    const f = await supabase.from('v_ward_flags').select('priority_flag, priority_reason, priority_set_at, priority_set_by_name').eq('admission_id', admissionId).maybeSingle();
    setFlags((f.data as Flags) ?? null);
    // Next patient in the same ward who still needs today's round.
    if (p.data) {
      const ward = await supabase.from('v_inpatients').select('admission_id, bed_sort, rounds_today, ward_id').eq('unit_id', (p.data as Inpatient).unit_id)
        .order('ward_sort').order('bed_sort');
      const same = ((ward.data ?? []) as Inpatient[]).filter((x) => (wardId === 'all' ? true : wardId === 'none' ? !x.ward_id : x.ward_id === (wardId || (p.data as Inpatient).ward_id)));
      const idx = same.findIndex((x) => x.admission_id === admissionId);
      const after = [...same.slice(idx + 1), ...same.slice(0, Math.max(idx, 0))].find((x) => x.rounds_today === 0 && x.admission_id !== admissionId);
      setNextId(after?.admission_id ?? null);
    }
  }, [admissionId, wardId]);
  useEffect(() => { if (admissionId) { setSaved(''); setShowOlder(false); load(); } }, [admissionId, load]);

  if (err) return <div className="msg err">{err}</div>;
  if (!pt) return <p className="muted">Loading…</p>;

  const latest = entries[0];
  const older = entries.slice(1);

  return (
    <div className="stack">
      <div className="card" style={{ padding: 12 }}>
        <div className="spread">
          <div>
            <div style={{ fontSize: 17, fontWeight: 700, color: 'var(--navy)' }}>{pt.bed ?? 'No bed'} · {pt.full_name}</div>
            <div className="muted small">{pt.age_years}/{pt.sex} · IP {pt.ip_number} · {pt.diagnosis ?? 'No diagnosis yet'}</div>
          </div>
          <div className="row" style={{ gap: 6 }}>
            {pt.postop_day != null && <span className="badge teal">POD {pt.postop_day}</span>}
            <Link href={`/patient/?id=${pt.patient_id}`} className="small">Record</Link>
          </div>
        </div>
        {pt.allergies && <div className="msg err small" style={{ marginTop: 8, padding: '6px 10px' }}><b>Allergy:</b> {pt.allergies}</div>}
        <PriorityBar admissionId={admissionId} flags={flags} onChange={load} />
      </div>

      {saved && (
        <div className="msg ok spread">
          <span>{saved}</span>
          {nextId ? <Link className="btn teal" href={`/round/?a=${nextId}&ward=${wardId}`}>Next bed →</Link>
            : <Link className="btn ghost" href="/rounds/">Back to ward</Link>}
        </div>
      )}

      {latest && <EntryCard e={latest} amends={amends} onChange={load} title="Last note" />}
      {older.length > 0 && (
        showOlder ? older.map((e) => <EntryCard key={e.id} e={e} amends={amends} onChange={load} />)
          : <button className="ghost" onClick={() => setShowOlder(true)}>Show {older.length} earlier note{older.length > 1 ? 's' : ''}</button>
      )}
      {!latest && <p className="muted small">No ward-round notes yet for this admission.</p>}

      <Consults admissionId={admissionId} />

      {s.can('round.write') && (
        <NewEntry admissionId={admissionId} tasks={tasks} last={latest ? effective(latest, amends) : null}
          onSaved={(goNext) => {
            if (goNext && nextId) router.push(`/round/?a=${nextId}&ward=${wardId}`);
            else { setSaved(nextId ? 'Round saved.' : 'Round saved. Every patient here now has a round today.'); load(); window.scrollTo({ top: 0, behavior: 'smooth' }); }
          }} hasNext={!!nextId} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------- high-priority flag
function PriorityBar({ admissionId, flags, onChange }: { admissionId: string; flags: Flags | null; onChange: () => void }) {
  const s = useSession();
  const [editing, setEditing] = useState(false);
  const [reason, setReason] = useState('');
  const [err, setErr] = useState('');
  const set = async (on: boolean) => {
    setErr('');
    const { error } = await supabase.rpc('set_priority_flag', { p_admission: admissionId, p_on: on, p_reason: on ? reason.trim() : null });
    if (error) setErr(friendlyError(error)); else { setEditing(false); setReason(''); onChange(); }
  };
  const on = !!flags?.priority_flag;
  if (!on && !s.can('round.write')) return null;
  return (
    <div style={{ marginTop: 8 }} className="stack small">
      {on && (
        <div className="msg err spread" style={{ padding: '6px 10px', margin: 0 }}>
          <span><b>High priority:</b> {flags?.priority_reason} <span className="muted">· {flags?.priority_set_by_name ?? '—'}, {fmtDateTime(flags?.priority_set_at)}</span></span>
          {s.can('round.write') && <button type="button" className="ghost" style={{ padding: '4px 10px' }} onClick={() => set(false)}>Clear</button>}
        </div>
      )}
      {!on && !editing && <button type="button" className="ghost" style={{ padding: '5px 10px', alignSelf: 'flex-start' }} onClick={() => setEditing(true)}>Mark high priority</button>}
      {!on && editing && (
        <form className="row" style={{ gap: 6, flexWrap: 'nowrap' }} onSubmit={(e) => { e.preventDefault(); set(true); }}>
          <input required autoFocus value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why, e.g. watch for leak, sepsis" />
          <button>Flag</button><button type="button" className="ghost" onClick={() => setEditing(false)}>Cancel</button>
        </form>
      )}
      {err && <div className="msg err">{err}</div>}
    </div>
  );
}

// ---------------------------------------------------------------- one saved entry
const FIELD_LABEL: Record<string, string> = {
  clinical_status: 'Clinical status', vitals: 'Vitals', wound: 'Wound', drains: 'Drains', intake_output: 'Intake / output',
  ...Object.fromEntries(TEXT_FIELDS.map((f) => [f.k, f.label])),
};

function showValue(field: string, value: string | null) {
  if (!value) return '—';
  if (field === 'clinical_status') return statusLabel(value);
  if (!JSON_FIELDS.includes(field)) return value;
  try {
    const j = JSON.parse(value);
    if (field === 'wound') return woundLine(j) || '—';
    if (field === 'drains') return drainsLine(j) || '—';
    if (field === 'intake_output') return ioLine(j) || '—';
    return vitalsLine(j) || '—';
  } catch { return value; }
}

function Line({ label, value, amended }: { label: string; value: string; amended?: boolean }) {
  return (
    <div className="small"><span className="muted">{label}:</span> {value}
      {amended && <span className="badge warn" style={{ marginLeft: 6 }}>Amended</span>}</div>
  );
}

function EntryCard({ e, amends, onChange, title }: { e: Entry; amends: Amendment[]; onChange: () => void; title?: string }) {
  const s = useSession();
  const v = effective(e, amends);
  const mine = amends.filter((a) => a.entry_id === e.id).sort((a, b) => a.amended_at.localeCompare(b.amended_at));
  const [amending, setAmending] = useState(false);
  const [err, setErr] = useState('');
  const am = (k: string) => v.amendedFields.includes(k);

  const verify = async () => {
    const { error } = await supabase.rpc('verify_ward_round', { p_entry_id: e.id });
    if (error) setErr(friendlyError(error)); else onChange();
  };

  const structured = !!(v.drains?.length || v.intake_output);
  const vl = vitalsLine(v.vitals, structured ? ['urine', 'drain'] : []);
  const objective: { label: string; value: string; k: string }[] = [
    ...(vl ? [{ label: 'Vitals', value: vl, k: 'vitals' }] : []),
    ...(v.general_exam ? [{ label: 'General examination', value: v.general_exam, k: 'general_exam' }] : []),
    ...(v.systemic_exam ? [{ label: 'Systemic examination', value: v.systemic_exam, k: 'systemic_exam' }] : []),
    ...(woundLine(v.wound) ? [{ label: 'Wound', value: woundLine(v.wound), k: 'wound' }] : []),
    ...(drainsLine(v.drains) ? [{ label: 'Drains', value: drainsLine(v.drains), k: 'drains' }] : []),
    ...(ioLine(v.intake_output, v.drains) ? [{ label: 'Intake / output', value: ioLine(v.intake_output, v.drains), k: 'intake_output' }] : []),
    ...(v.investigation_summary ? [{ label: 'Investigations', value: v.investigation_summary, k: 'investigation_summary' }] : []),
  ];
  const textRows = (fields: readonly string[]) => fields.filter((k) => v[k as TextField]).map((k) => (
    <Line key={k} label={FIELD_LABEL[k]} value={v[k as TextField] as string} amended={am(k)} />));

  return (
    <div className="card stack" style={{ gap: 6, padding: 12 }}>
      <div className="spread">
        <span className="small"><b>{title ? `${title} · ` : ''}{fmtDateTime(e.round_at)}</b> · {ROUND_TYPES.find((r) => r.v === e.round_type)?.label}
          {e.postop_day != null && ` · POD ${e.postop_day}`}</span>
        <span className="row" style={{ gap: 4 }}><StatusBadge s={v.clinical_status} />{am('clinical_status') && <span className="badge warn">Amended</span>}</span>
      </div>
      {[
        { key: 'S', rows: textRows(SOAP[0].fields) },
        { key: 'O', rows: objective.map((o) => <Line key={o.k} label={o.label} value={o.value} amended={am(o.k)} />) },
        { key: 'A', rows: textRows(SOAP[2].fields) },
        { key: 'P', rows: textRows(SOAP[3].fields) },
      ].filter((b) => b.rows.length > 0).map((b) => (
        <div key={b.key} className="row" style={{ gap: 8, alignItems: 'flex-start', flexWrap: 'nowrap' }}>
          <span className="badge navy" style={{ minWidth: 22, textAlign: 'center' }} title={SOAP.find((x) => x.key === b.key)?.label}>{b.key}</span>
          <div className="stack" style={{ gap: 3, flex: 1 }}>{b.rows}</div>
        </div>
      ))}
      {mine.length > 0 && (
        <details className="small">
          <summary style={{ cursor: 'pointer', color: 'var(--muted)' }}>{mine.length} amendment{mine.length > 1 ? 's' : ''} · original kept</summary>
          {mine.map((a) => (
            <div key={a.id} style={{ borderLeft: '2px solid var(--line)', paddingLeft: 8, marginTop: 6 }}>
              <b>{FIELD_LABEL[a.field] ?? a.field}</b> · {fmtDateTime(a.amended_at)} · {a.author?.full_name}<br />
              <span className="muted">Was:</span> {showValue(a.field, a.old_value)}<br />
              <span className="muted">Now:</span> {showValue(a.field, a.new_value)}<br />
              <span className="muted">Reason:</span> {a.reason}
            </div>
          ))}
        </details>
      )}
      <div className="spread small">
        <span className="muted">By {e.author?.full_name ?? '—'}{e.verified_at ? ` · verified by ${e.verifier?.full_name ?? '—'}` : ''}</span>
        <span className="row" style={{ gap: 6 }}>
          {s.can('round.amend') && !amending && <button className="ghost" style={{ padding: '5px 10px' }} onClick={() => setAmending(true)}>Amend</button>}
          {e.verified_at ? <span className="badge ok">Verified</span>
            : s.can('round.verify') ? <button className="teal" style={{ padding: '5px 12px' }} onClick={verify}>Verify</button>
            : <span className="badge">Not verified</span>}
        </span>
      </div>
      {amending && <AmendForm e={v} onDone={() => { setAmending(false); onChange(); }} />}
      {err && <div className="msg err">{err}</div>}
    </div>
  );
}

function AmendForm({ e, onDone }: { e: Entry; onDone: () => void }) {
  const [field, setField] = useState<string>('plan');
  const textOf = (f: string) => (f === 'clinical_status' ? e.clinical_status : (e[f as TextField] ?? ''));
  const [value, setValue] = useState(textOf('plan'));
  const [wound, setWound] = useState<Wound>(e.wound ?? {});
  const [drains, setDrains] = useState<Drain[]>(e.drains ?? []);
  const [io, setIo] = useState<IntakeOutput>(e.intake_output ?? {});
  const [reason, setReason] = useState('');
  const [err, setErr] = useState('');
  useEffect(() => {
    setValue(textOf(field)); setWound(e.wound ?? {}); setDrains(e.drains ?? []); setIo(e.intake_output ?? {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [field, e]);

  const save = async (ev: FormEvent) => {
    ev.preventDefault();
    const nv = field === 'wound' ? JSON.stringify(cleanWound(wound) ?? {})
      : field === 'drains' ? JSON.stringify(cleanDrains(drains) ?? [])
      : field === 'intake_output' ? JSON.stringify(cleanIo(io) ?? {}) : value;
    const { error } = await supabase.from('ward_round_amendments').insert({ entry_id: e.id, field, new_value: nv, reason: reason.trim() });
    if (error) setErr(friendlyError(error)); else onDone();
  };
  return (
    <form className="stack" onSubmit={save} style={{ background: '#fafbfc', border: '1px solid var(--line)', borderRadius: 8, padding: 10, gap: 8 }}>
      <div className="small muted">The original note is kept. Your correction, name, time and reason are added on top.</div>
      <select value={field} onChange={(x) => setField(x.target.value)}>
        <option value="clinical_status">Clinical status</option>
        {TEXT_FIELDS.map((f) => <option key={f.k} value={f.k}>{f.label}</option>)}
        <option value="wound">Wound</option><option value="drains">Drains</option><option value="intake_output">Intake / output</option>
      </select>
      {field === 'clinical_status' && <select value={value} onChange={(x) => setValue(x.target.value)}>{STATUSES.map((st) => <option key={st.v} value={st.v}>{st.label}</option>)}</select>}
      {field === 'wound' && <WoundEditor w={wound} onChange={setWound} />}
      {field === 'drains' && <DrainsEditor d={drains} onChange={setDrains} />}
      {field === 'intake_output' && <IoEditor io={io} drains={e.drains} onChange={setIo} />}
      {!['clinical_status', 'wound', 'drains', 'intake_output'].includes(field) && <textarea value={value} onChange={(x) => setValue(x.target.value)} required />}
      <input required minLength={3} value={reason} onChange={(x) => setReason(x.target.value)} placeholder="Reason for the correction" />
      {err && <div className="msg err">{err}</div>}
      <div className="row"><button>Save amendment</button><button type="button" className="ghost" onClick={onDone}>Cancel</button></div>
    </form>
  );
}

// ---------------------------------------------------------------- structured editors
const num = (x: string) => (x.trim() === '' || Number.isNaN(Number(x)) ? null : Number(x));

function cleanWound(w: Wound): Wound | null {
  const out = Object.fromEntries(Object.entries(w).filter(([, x]) => typeof x === 'string' && x.trim() !== '').map(([k, x]) => [k, (x as string).trim()]));
  const meaningful = Object.keys(out).some((k) => k !== 'site');
  return meaningful ? out : null;
}
function cleanDrains(d: Drain[]): Drain[] | null {
  const out = d.filter((x) => x.name.trim()).map((x) => ({ name: x.name.trim(), output_ml: x.removed ? null : x.output_ml ?? null,
    ...(x.nature && !x.removed ? { nature: x.nature } : {}), ...(x.removed ? { removed: true } : {}) }));
  return out.length ? out : null;
}
function cleanIo(io: IntakeOutput): IntakeOutput | null {
  const out = Object.fromEntries(Object.entries(io).filter(([, x]) => typeof x === 'number'));
  return Object.keys(out).length ? out : null;
}

function Chips({ list, value, onPick }: { list: readonly { v: string; label: string }[]; value?: string; onPick: (v: string) => void }) {
  return (
    <div className="row" style={{ gap: 4 }}>
      {list.map((o) => (
        <button type="button" key={o.v} className={value === o.v ? '' : 'ghost'} aria-pressed={value === o.v}
          style={{ padding: '5px 10px', fontSize: 13 }} onClick={() => onPick(value === o.v ? '' : o.v)}>{o.label}</button>
      ))}
    </div>
  );
}

function WoundEditor({ w, onChange }: { w: Wound; onChange: (w: Wound) => void }) {
  return (
    <div className="stack" style={{ gap: 6 }}>
      <input value={w.site ?? ''} onChange={(e) => onChange({ ...w, site: e.target.value })} placeholder="Site, e.g. midline laparotomy, right inguinal" />
      <Chips list={WOUND_STATUS} value={w.status} onPick={(v) => onChange({ ...w, status: v })} />
      <div className="small muted">Discharge</div>
      <Chips list={WOUND_DISCHARGE} value={w.discharge} onPick={(v) => onChange({ ...w, discharge: v })} />
      <div className="grid g2">
        <select value={w.dressing ?? ''} onChange={(e) => onChange({ ...w, dressing: e.target.value })} aria-label="Dressing">
          <option value="">Dressing…</option>{DRESSING.map((o) => <option key={o.v} value={o.v}>{o.label}</option>)}</select>
        <select value={w.sutures ?? ''} onChange={(e) => onChange({ ...w, sutures: e.target.value })} aria-label="Sutures">
          <option value="">Sutures…</option>{SUTURES.map((o) => <option key={o.v} value={o.v}>{o.label}</option>)}</select>
      </div>
      <input value={w.note ?? ''} onChange={(e) => onChange({ ...w, note: e.target.value })} placeholder="Anything else about the wound" />
    </div>
  );
}

function DrainsEditor({ d, onChange }: { d: Drain[]; onChange: (d: Drain[]) => void }) {
  const set = (i: number, x: Partial<Drain>) => onChange(d.map((y, j) => (j === i ? { ...y, ...x } : y)));
  return (
    <div className="stack" style={{ gap: 6 }}>
      {d.map((x, i) => (
        <div key={i} className="stack" style={{ gap: 4, borderLeft: '2px solid var(--line)', paddingLeft: 8 }}>
          <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
            <input value={x.name} onChange={(e) => set(i, { name: e.target.value })} placeholder="Drain, e.g. right subhepatic" />
            <input inputMode="numeric" value={x.output_ml ?? ''} disabled={x.removed} onChange={(e) => set(i, { output_ml: num(e.target.value) })}
              placeholder="ml" style={{ width: 80 }} aria-label="Output in ml" />
          </div>
          <div className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
            <select value={x.nature ?? ''} disabled={x.removed} onChange={(e) => set(i, { nature: e.target.value })} aria-label="Nature of output">
              <option value="">Nature…</option>{DRAIN_NATURE.map((o) => <option key={o.v} value={o.v}>{o.label}</option>)}</select>
            <label className="row small" style={{ gap: 4, margin: 0, flexWrap: 'nowrap', whiteSpace: 'nowrap' }}>
              <input type="checkbox" checked={!!x.removed} onChange={(e) => set(i, { removed: e.target.checked })} style={{ width: 18, height: 18 }} /> Removed today</label>
            <a href="#" className="small" onClick={(e) => { e.preventDefault(); onChange(d.filter((_, j) => j !== i)); }}>Remove row</a>
          </div>
        </div>
      ))}
      <button type="button" className="ghost" style={{ alignSelf: 'flex-start', padding: '5px 10px' }} onClick={() => onChange([...d, { name: '' }])}>Add drain</button>
    </div>
  );
}

function IoEditor({ io, drains, onChange }: { io: IntakeOutput; drains?: Drain[] | null; onChange: (io: IntakeOutput) => void }) {
  const t = ioTotals(io, drains);
  return (
    <div className="stack" style={{ gap: 4 }}>
      <div className="grid g3">
        {IO_FIELDS.map((f) => (
          <label key={f.k} className="small" style={{ margin: 0 }}>{f.label} ml
            <input inputMode="numeric" value={io[f.k] ?? ''} onChange={(e) => onChange({ ...io, [f.k]: num(e.target.value) })} style={{ marginTop: 3 }} />
          </label>
        ))}
      </div>
      {t && (t.input > 0 || t.output > 0) && (
        <div className="small"><b>24 h:</b> in {t.input} · out {t.output}{drainTotal(drains) ? ` (drains ${drainTotal(drains)})` : ''} ·
          {' '}<span className={`badge ${Math.abs(t.balance) > 1000 ? 'warn' : ''}`}>balance {t.balance > 0 ? '+' : ''}{t.balance} ml</span></div>
      )}
    </div>
  );
}

function Section({ letter, title, children }: { letter: string; title: string; children: React.ReactNode }) {
  return (
    <div className="stack" style={{ gap: 8 }}>
      <div className="row" style={{ gap: 8 }}><span className="badge navy" style={{ minWidth: 22, textAlign: 'center' }}>{letter}</span>
        <b className="small" style={{ color: 'var(--navy)' }}>{title}</b></div>
      {children}
    </div>
  );
}

function Fold({ title, summary, open, onOpen, children }: { title: string; summary?: string; open: boolean; onOpen: () => void; children: React.ReactNode }) {
  return (
    <div style={{ background: '#fafbfc', border: '1px solid var(--line)', borderRadius: 8, padding: 10 }} className="stack">
      <button type="button" className="ghost spread" style={{ border: 0, padding: 0, background: 'none', fontWeight: 600, width: '100%' }} onClick={onOpen} aria-expanded={open}>
        <span>{title}</span><span className="muted small" style={{ fontWeight: 400 }}>{open ? 'Hide' : summary || 'Add'}</span>
      </button>
      {open && children}
    </div>
  );
}

// ---------------------------------------------------------------- new entry
function NewEntry({ admissionId, tasks, last, onSaved, hasNext }: {
  admissionId: string; tasks: Task[]; last: (Entry & { amendedFields: string[] }) | null; onSaved: (goNext: boolean) => void; hasNext: boolean;
}) {
  const lastVitals = last?.vitals ?? {};
  const carriedDrains = (): Drain[] => (last?.drains ?? []).filter((x) => !x.removed).map((x) => ({ name: x.name }));
  const carriedWound = (): Wound => (last?.wound?.site ? { site: last.wound.site } : {});
  const hourIST = Number(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false }));
  const [roundType, setRoundType] = useState(hourIST < 14 ? 'morning' : hourIST < 21 ? 'evening' : 'night');
  const [status, setStatus] = useState('');
  const [vitals, setVitals] = useState<Record<string, string>>({});
  const [text, setText] = useState<Partial<Record<TextField, string>>>({});
  const [more, setMore] = useState(false);
  const [wound, setWound] = useState<Wound>(carriedWound);
  const [drains, setDrains] = useState<Drain[]>(carriedDrains);
  const [io, setIo] = useState<IntakeOutput>({});
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [done, setDone] = useState<string[]>([]);
  const [newTasks, setNewTasks] = useState<{ kind: string; description: string }[]>([]);
  const [taskText, setTaskText] = useState('');
  const [taskKind, setTaskKind] = useState('task');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const reset = () => {
    setStatus(''); setVitals({}); setText({}); setDone([]); setNewTasks([]); setTaskText(''); setMore(false); setErr('');
    setWound(carriedWound()); setDrains(carriedDrains()); setIo({});
    setOpen({ wound: !!last?.wound, drains: !!carriedDrains().length, io: !!last?.intake_output });
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(reset, [admissionId, last?.id]);

  const save = async (goNext: boolean) => {
    if (!status) { setErr('Choose the clinical status (A).'); return; }
    setBusy(true); setErr('');
    const v: Record<string, string> = Object.fromEntries(Object.entries(vitals).filter(([, x]) => x.trim() !== ''));
    const w = cleanWound(wound); const d = cleanDrains(drains); const i = cleanIo(io);
    // Keep the old urine / drain vitals filled so earlier reports and trends keep working.
    if (i?.urine_ml != null && !v.urine) v.urine = String(i.urine_ml);
    if (d && d.some((x) => typeof x.output_ml === 'number') && !v.drain) v.drain = String(drainTotal(d));
    const entry: Record<string, unknown> = { admission_id: admissionId, round_type: roundType, clinical_status: status, vitals: v,
      wound: w, drains: d, intake_output: i };
    TEXT_FIELDS.forEach((f) => { const x = text[f.k]?.trim(); if (x) entry[f.k] = x; });
    const pendingNew = taskText.trim() ? [...newTasks, { kind: taskKind, description: taskText.trim() }] : newTasks;
    const { error } = await supabase.rpc('add_ward_round', { p_entry: entry, p_new_tasks: pendingNew, p_closed_task_ids: done });
    setBusy(false);
    if (error) { setErr(friendlyError(error)); return; }
    reset();
    onSaved(goNext);
  };

  const field = (k: TextField, rows = 54) => {
    const f = TEXT_FIELDS.find((x) => x.k === k)!;
    return (
      <label key={k} className="small" style={{ margin: 0 }}>{f.label}
        <textarea value={text[k] ?? ''} onChange={(e) => setText({ ...text, [k]: e.target.value })} style={{ marginTop: 3, minHeight: rows }} />
      </label>
    );
  };
  const toggle = (k: string) => setOpen({ ...open, [k]: !open[k] });

  return (
    <form className="card stack" onSubmit={(e) => { e.preventDefault(); save(false); }} style={{ gap: 14 }}>
      <div className="spread">
        <h2 style={{ margin: 0 }}>New round note</h2>
        <select value={roundType} onChange={(e) => setRoundType(e.target.value)} style={{ width: 'auto', padding: '6px 10px' }} aria-label="Round type">
          {ROUND_TYPES.map((r) => <option key={r.v} value={r.v}>{r.label}</option>)}
        </select>
      </div>

      <Section letter="S" title="Subjective">
        {field('complaints', 70)}
      </Section>

      <Section letter="O" title="Objective">
        <div className="grid g3">
          {VITALS.filter((x) => x.k !== 'urine' && x.k !== 'drain').map((x) => (
            <label key={x.k} className="small" style={{ margin: 0 }}>{x.label}
              <input inputMode={x.mode as 'numeric'} value={vitals[x.k] ?? ''} placeholder={lastVitals?.[x.k] ?? ''}
                onChange={(e) => setVitals({ ...vitals, [x.k]: e.target.value })} style={{ marginTop: 3 }} />
            </label>
          ))}
        </div>
        <p className="muted small" style={{ margin: '-4px 0 0' }}>Grey numbers are the last recorded values.</p>
        {more && <>{field('general_exam')}{field('systemic_exam')}</>}
        <Fold title="Wound" summary={woundLine(cleanWound(wound)) || (wound.site ? `${wound.site} · add today's look` : 'Add')} open={!!open.wound} onOpen={() => toggle('wound')}>
          <WoundEditor w={wound} onChange={setWound} />
        </Fold>
        <Fold title="Drains" summary={drains.length ? `${drains.length} drain${drains.length > 1 ? 's' : ''} · enter today's output` : 'Add'} open={!!open.drains} onOpen={() => toggle('drains')}>
          <DrainsEditor d={drains} onChange={setDrains} />
        </Fold>
        <Fold title="Intake / output (24 h)" open={!!open.io} onOpen={() => toggle('io')}>
          <IoEditor io={io} drains={cleanDrains(drains)} onChange={setIo} />
        </Fold>
        {more && field('investigation_summary')}
      </Section>

      <Section letter="A" title="Assessment">
        <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
          <legend className="small muted" style={{ marginBottom: 6 }}>Clinical status <span style={{ color: 'var(--bad)' }}>*</span></legend>
          <div className="row" style={{ gap: 6 }}>
            {STATUSES.map((st) => (
              <button type="button" key={st.v} onClick={() => setStatus(st.v)}
                className={status === st.v ? '' : 'ghost'} aria-pressed={status === st.v}
                style={{ padding: '8px 12px', fontWeight: 600, ...(status === st.v && (st.v === 'critical' || st.v === 'worsening') ? { background: 'var(--bad)', borderColor: 'var(--bad)' } : {}) }}>
                {st.label}
              </button>
            ))}
          </div>
        </fieldset>
        {more && field('assessment')}
      </Section>

      <Section letter="P" title="Plan">
        {field('plan', 70)}
        {more && <>{field('current_treatment')}{field('consultant_instructions')}{field('discharge_plan')}</>}
        <div className="stack" style={{ gap: 6, background: '#fafbfc', border: '1px solid var(--line)', borderRadius: 8, padding: 10 }}>
          <div className="small muted" style={{ fontWeight: 600 }}>Pending tasks and investigations</div>
          {tasks.length === 0 && newTasks.length === 0 && <div className="small muted">None carried forward.</div>}
          {tasks.map((t) => (
            <label key={t.id} className="row small" style={{ gap: 8, margin: 0, color: 'var(--ink)', flexWrap: 'nowrap' }}>
              <input type="checkbox" checked={done.includes(t.id)} style={{ width: 20, height: 20, flexShrink: 0 }}
                onChange={(e) => setDone(e.target.checked ? [...done, t.id] : done.filter((x) => x !== t.id))} />
              <span style={{ textDecoration: done.includes(t.id) ? 'line-through' : 'none' }}>
                {t.kind === 'investigation' && <span className="badge" style={{ marginRight: 4 }}>Inv</span>}{t.description}
              </span>
            </label>
          ))}
          {newTasks.map((t, i) => (
            <div key={i} className="spread small"><span><span className="badge teal" style={{ marginRight: 4 }}>New</span>{t.description}</span>
              <a href="#" onClick={(e) => { e.preventDefault(); setNewTasks(newTasks.filter((_, j) => j !== i)); }}>Remove</a></div>
          ))}
          <div className="row" style={{ flexWrap: 'nowrap', gap: 6 }}>
            <select value={taskKind} onChange={(e) => setTaskKind(e.target.value)} style={{ width: 110 }} aria-label="Task type">
              <option value="task">Task</option><option value="investigation">Investigation</option><option value="dressing">Dressing</option></select>
            <input value={taskText} onChange={(e) => setTaskText(e.target.value)} placeholder="Add a task to carry forward"
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (taskText.trim()) { setNewTasks([...newTasks, { kind: taskKind, description: taskText.trim() }]); setTaskText(''); } } }} />
            <button type="button" className="ghost" onClick={() => { if (taskText.trim()) { setNewTasks([...newTasks, { kind: taskKind, description: taskText.trim() }]); setTaskText(''); } }}>Add</button>
          </div>
        </div>
      </Section>

      {!more && <button type="button" className="ghost" onClick={() => setMore(true)}>More fields: examination, investigations, assessment, treatment, consultant instructions, discharge plan</button>}
      <button type="button" className="ghost" onClick={() => { setMore(true); setOpen({ ...open, wound: true, drains: true, io: true }); setText((t) => ({
        ...t,
        complaints: t.complaints || 'Pain: \nNausea / vomiting: \nFlatus / stools: \nOral intake: ',
        systemic_exam: t.systemic_exam || 'Abdomen: soft / distended; bowel sounds: \nCalves: ',
        plan: t.plan || 'Diet: \nDrain: \nCatheter: \nMobilisation: \nAntibiotics: day ' })); }}>Use post-op note template</button>

      {err && <div className="msg err">{err}</div>}
      <div className="grid g2">
        <button disabled={busy} className="ghost">{busy ? 'Saving…' : 'Save'}</button>
        <button type="button" disabled={busy} className="teal" onClick={() => save(hasNext)}>{hasNext ? 'Save · next bed' : 'Save · ward done'}</button>
      </div>
      <p className="muted small" style={{ margin: 0 }}>Saved notes cannot be edited or deleted. Corrections are added as amendments with a reason.</p>
    </form>
  );
}
