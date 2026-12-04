'use client';
import { Suspense, useState, type FormEvent } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useSession } from '@/lib/session';
import { supabase, friendlyError } from '@/lib/supabase';
import { useLive, must, type Inpatient } from '@/lib/data';
import { usePersonnel } from '@/lib/personnel';
import { fmtDate, fmtDateTime } from '@/lib/format';
import { TASK_KIND, TASK_STATUS, todayIst } from '@/lib/workflow';
import { InvestigationRow, type Inv } from '@/components/InvestigationRow';

type Task = { id: string; admission_id: string | null; kind: string; description: string; status: string; created_at: string;
  assigned_person_id: string | null; due_on: string | null; closed_at: string | null; escalation_level: number };
type Hist = { id: string; description: string; kind: string; status: string; status_reason: string | null; due_on: string | null;
  created_at: string; closed_at: string | null; verified_at: string | null; created_by_name: string | null; closed_by_name: string | null;
  verified_by_name: string | null; assigned_name: string | null; patient_name: string | null; patient_id: string | null;
  closed_late: boolean; escalation_level: number };

const VIEWS = [{ k: 'mine', label: 'My tasks' }, { k: 'open', label: 'All pending' }, { k: 'overdue', label: 'Overdue' },
  { k: 'verify', label: 'To verify' }, { k: 'tests', label: 'Investigations' }, { k: 'history', label: 'History' }] as const;
const ESCALATED = ['', 'Escalated to senior resident', 'Escalated to faculty'];

/** Tasks for PGs and interns, with faculty verification; and pending investigations across the unit. */
export default function TasksPage() { return <Suspense><Tasks /></Suspense>; }

function Tasks() {
  const s = useSession();
  const unitId = s.unit?.id;
  const people = usePersonnel(s.unit?.id);
  const me = people.filter((p) => p.user_id === s.session?.user.id).map((p) => p.id);
  const [view, setView] = useState<(typeof VIEWS)[number]['k']>((useSearchParams().get('v') as 'mine') ?? 'mine');
  const [adding, setAdding] = useState(false);
  const [err, setErr] = useState('');
  const [asking, setAsking] = useState<{ id: string; status: string } | null>(null);
  const [reason, setReason] = useState('');
  const today = todayIst();

  const live = useLive(async () => {
    const [t, pts, inv] = await Promise.all([
      must(supabase.from('care_tasks').select('id, admission_id, kind, description, status, created_at, assigned_person_id, due_on, closed_at, escalation_level')
        .eq('unit_id', unitId!).in('status', ['open', 'in_progress', 'done']).order('created_at')),
      must(supabase.from('v_inpatients').select('admission_id, full_name, bed, ward, ip_number, patient_id').eq('unit_id', unitId!).order('ward_sort').order('bed_sort')),
      must(supabase.from('investigations').select('id, admission_id, name, status, result, ordered_at, resulted_at, abnormal, assigned_person_id, collected_at, reviewed_at')
        .eq('unit_id', unitId!).or('status.eq.pending,and(status.eq.resulted,reviewed_at.is.null)').order('ordered_at')),
    ]);
    return { tasks: t as Task[], pts: pts as Pick<Inpatient, 'admission_id' | 'full_name' | 'bed' | 'ward' | 'ip_number' | 'patient_id'>[], inv: inv as Inv[] };
  }, ['care_tasks', 'investigations', 'admissions'], [unitId]);

  const pt = (aid: string | null) => live.data?.pts.find((p) => p.admission_id === aid);
  const isOverdue = (t: Task) => !!t.due_on && t.due_on < today && ['open', 'in_progress'].includes(t.status);
  const tasks = (live.data?.tasks ?? []).filter((t) =>
    view === 'mine' ? me.includes(t.assigned_person_id ?? '') && t.status !== 'done'
    : view === 'open' ? ['open', 'in_progress'].includes(t.status)
    : view === 'overdue' ? isOverdue(t)
    : view === 'verify' ? t.status === 'done' : false);
  const counts: Record<string, number | null> = {
    mine: (live.data?.tasks ?? []).filter((t) => me.includes(t.assigned_person_id ?? '') && t.status !== 'done').length,
    open: (live.data?.tasks ?? []).filter((t) => ['open', 'in_progress'].includes(t.status)).length,
    overdue: (live.data?.tasks ?? []).filter(isOverdue).length,
    verify: (live.data?.tasks ?? []).filter((t) => t.status === 'done').length,
    tests: live.data?.inv.length ?? 0,
    history: null,
  };

  const setStatus = async (id: string, st: string, why?: string) => {
    setErr('');
    const { error } = await supabase.rpc('set_task_status', { p_task: id, p_status: st, ...(why ? { p_reason: why } : {}) });
    if (error) setErr(friendlyError(error)); else { setAsking(null); setReason(''); live.reload(); }
  };

  return (
    <div className="stack">
      <div className="tabs">{VIEWS.filter((v) => v.k !== 'verify' || s.can('task.verify')).map((v) =>
        <button key={v.k} className={view === v.k ? 'on' : ''} onClick={() => setView(v.k)}>{v.label}{counts[v.k] != null ? ` · ${counts[v.k]}` : ''}</button>)}</div>
      {!['tests', 'history'].includes(view) && s.can('round.write') && !adding && <button className="teal" onClick={() => setAdding(true)}>+ New task</button>}
      {adding && <NewTask pts={live.data?.pts ?? []} onDone={() => { setAdding(false); live.reload(); }} />}
      {err && <div className="msg err">{err}</div>}
      {live.error && <div className="msg err">{live.error}</div>}
      {view === 'mine' && me.length === 0 && <div className="msg info small">Your login is not linked to a name in Unit personnel, so no tasks are assigned to you yet.</div>}

      {view === 'history' && <History />}

      {!['tests', 'history'].includes(view) && (
        <div className="mobile-list">
          {live.data && tasks.length === 0 && <p className="muted">Nothing here.</p>}
          {tasks.map((t) => {
            const p = pt(t.admission_id);
            const mine = me.includes(t.assigned_person_id ?? '');
            const canMove = s.can('round.write') || (mine && s.can('task.update'));
            return (
              <div key={t.id} className="mcard stack" style={{ gap: 4 }}>
                <div className="spread"><b>{t.description}</b>
                  <span className={`badge ${t.status === 'done' ? 'ok' : t.status === 'in_progress' ? 'teal' : 'warn'}`}>{TASK_STATUS[t.status]}</span></div>
                <div className="small muted">{TASK_KIND[t.kind] ?? t.kind}{p ? <> · <Link href={`/patient/?id=${p.patient_id}`}>{p.bed ?? 'No bed'} {p.full_name}</Link></> : ''}
                  {t.assigned_person_id ? ` · ${people.find((x) => x.id === t.assigned_person_id)?.full_name ?? ''}` : ' · Unassigned'}
                  {t.due_on ? ` · due ${fmtDate(t.due_on)}` : ''}{isOverdue(t) ? ' (overdue)' : ''}</div>
                {t.escalation_level > 0 && isOverdue(t) && <div><span className="badge bad">{ESCALATED[t.escalation_level]}</span></div>}
                <div className="row" style={{ gap: 6 }}>
                  {canMove && t.status === 'open' && <button className="ghost" style={{ padding: '5px 10px' }} onClick={() => setStatus(t.id, 'in_progress')}>Start</button>}
                  {canMove && ['open', 'in_progress'].includes(t.status) && <button className="teal" style={{ padding: '5px 10px' }} onClick={() => setStatus(t.id, 'done')}>Completed</button>}
                  {s.can('task.verify') && t.status === 'done' && <button className="teal" style={{ padding: '5px 10px' }} onClick={() => setStatus(t.id, 'verified')}>Verify</button>}
                  {canMove && t.status === 'done' && <button className="ghost" style={{ padding: '5px 10px' }} onClick={() => setStatus(t.id, 'open')}>Reopen</button>}
                  {canMove && ['open', 'in_progress'].includes(t.status) && asking?.id !== t.id && <button className="ghost" style={{ padding: '5px 10px' }} onClick={() => { setAsking({ id: t.id, status: 'not_applicable' }); setReason(''); }}>Not applicable</button>}
                  {s.can('round.write') && ['open', 'in_progress'].includes(t.status) && asking?.id !== t.id && <button className="ghost" style={{ padding: '5px 10px' }} onClick={() => { setAsking({ id: t.id, status: 'cancelled' }); setReason(''); }}>Drop</button>}
                </div>
                {asking?.id === t.id && (
                  <form className="row" style={{ gap: 6, flexWrap: 'nowrap' }} onSubmit={(e) => { e.preventDefault(); setStatus(t.id, asking.status, reason.trim()); }}>
                    <input autoFocus required={asking.status === 'not_applicable'} value={reason} onChange={(e) => setReason(e.target.value)}
                      placeholder={asking.status === 'not_applicable' ? 'Why it is not applicable' : 'Why it is dropped (optional)'} />
                    <button>{asking.status === 'not_applicable' ? 'Mark N/A' : 'Drop'}</button>
                    <button type="button" className="ghost" onClick={() => setAsking(null)}>Back</button>
                  </form>
                )}
              </div>
            );
          })}
        </div>
      )}

      {view === 'tests' && (
        <div className="card stack" style={{ gap: 0 }}>
          <p className="small muted" style={{ margin: '0 0 6px' }}>Pending results and results not yet reviewed, for every inpatient.</p>
          {live.data?.inv.length === 0 && <p className="muted small">No pending investigations.</p>}
          {live.data?.inv.map((r) => {
            const p = pt(r.admission_id);
            return <InvestigationRow key={r.id} r={r} people={people} onChange={live.reload}
              extra={p ? <> · <Link href={`/patient/?id=${p.patient_id}`}>{p.bed ?? 'No bed'} {p.full_name}</Link></> : null} />;
          })}
        </div>
      )}
    </div>
  );
}

const HIST_TONE: Record<string, string> = { done: 'ok', verified: 'ok', cancelled: '', not_applicable: 'teal' };

/** Closed tasks, newest first: who closed them, when, why, and whether they were late. */
function History() {
  const s = useSession();
  const [days, setDays] = useState(7);
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const q = useLive(() => must(supabase.from('v_task_history').select('*').eq('unit_id', s.unit!.id).gte('closed_at', since)
    .order('closed_at', { ascending: false }).limit(300)) as Promise<Hist[]>, ['care_tasks'], [s.unit?.id, days]);
  const list = q.data ?? [];
  const late = list.filter((t) => t.closed_late).length;
  return (
    <div className="stack">
      <div className="spread small">
        <span className="muted">{list.length} closed{late ? ` · ${late} after the due date` : ''}</span>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} style={{ width: 'auto', padding: '5px 8px' }} aria-label="Period">
          <option value={1}>Last 24 hours</option><option value={7}>Last 7 days</option><option value={30}>Last 30 days</option></select>
      </div>
      {q.error && <div className="msg err">{q.error}</div>}
      {q.data && list.length === 0 && <p className="muted">No tasks closed in this period.</p>}
      <div className="mobile-list">
        {list.map((t) => (
          <div key={t.id} className="mcard stack" style={{ gap: 3 }}>
            <div className="spread"><b>{t.description}</b><span className={`badge ${HIST_TONE[t.status] ?? ''}`}>{TASK_STATUS[t.status] ?? t.status}</span></div>
            <div className="small muted">{TASK_KIND[t.kind] ?? t.kind}
              {t.patient_id ? <> · <Link href={`/patient/?id=${t.patient_id}`}>{t.patient_name}</Link></> : ''}
              {t.assigned_name ? ` · ${t.assigned_name}` : ''}{t.due_on ? ` · due ${fmtDate(t.due_on)}` : ''}</div>
            <div className="small">Closed {fmtDateTime(t.closed_at)} by {t.closed_by_name ?? '—'}
              {t.closed_late && <span style={{ color: 'var(--warn)' }}> · late</span>}
              {t.escalation_level > 0 && <span className="muted"> · was escalated</span>}
              {t.verified_at ? ` · verified by ${t.verified_by_name ?? '—'}` : ''}</div>
            {t.status_reason && <div className="small"><span className="muted">Reason:</span> {t.status_reason}</div>}
            <div className="small muted">Added {fmtDateTime(t.created_at)} by {t.created_by_name ?? '—'}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

function NewTask({ pts, onDone }: { pts: Pick<Inpatient, 'admission_id' | 'full_name' | 'bed'>[]; onDone: () => void }) {
  const s = useSession();
  const people = usePersonnel(s.unit?.id).filter((p) => ['pg', 'senior_resident', 'intern'].includes(p.category));
  const [f, setF] = useState({ description: '', kind: 'task', admission_id: '', assigned_person_id: '', due_on: '' });
  const [err, setErr] = useState('');
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = async (e: FormEvent) => {
    e.preventDefault(); setErr('');
    const { error } = await supabase.from('care_tasks').insert({ unit_id: s.unit!.id, description: f.description.trim(), kind: f.kind,
      admission_id: f.admission_id || null, assigned_person_id: f.assigned_person_id || null, due_on: f.due_on || null });
    if (error) setErr(friendlyError(error)); else onDone();
  };
  return (
    <form className="card stack" onSubmit={save}>
      <div className="field"><label className="req">Task</label><input required value={f.description} onChange={set('description')} placeholder="e.g. Collect CECT report" autoFocus /></div>
      <div className="grid g2">
        <div className="field"><label>Type</label><select value={f.kind} onChange={set('kind')}>{Object.entries(TASK_KIND).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
        <div className="field"><label>Assign to</label><select value={f.assigned_person_id} onChange={set('assigned_person_id')}><option value="">—</option>
          {people.map((p) => <option key={p.id} value={p.id}>{p.full_name}{p.category === 'intern' ? ' (Intern)' : ''}</option>)}</select></div>
        <div className="field"><label>Patient</label><select value={f.admission_id} onChange={set('admission_id')}><option value="">Not for one patient</option>
          {pts.map((p) => <option key={p.admission_id} value={p.admission_id}>{p.bed ?? 'No bed'} · {p.full_name}</option>)}</select></div>
        <div className="field"><label>Due</label><input type="date" value={f.due_on} onChange={set('due_on')} /></div>
      </div>
      {err && <div className="msg err">{err}</div>}
      <div className="row"><button>Add task</button><button type="button" className="ghost" onClick={onDone}>Cancel</button></div>
    </form>
  );
}
