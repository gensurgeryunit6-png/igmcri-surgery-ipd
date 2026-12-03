'use client';
import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useSession } from '@/lib/session';
import { supabase, friendlyError } from '@/lib/supabase';
import { useLive, must, LIVE_TABLES, type Inpatient, type Ward } from '@/lib/data';
import { usePersonnel, type Person } from '@/lib/personnel';
import { fmtDate, fmtDateTime, todayLabel } from '@/lib/format';
import { todayIst, TASK_KIND } from '@/lib/workflow';
import { wardShort, WARD_BUTTONS } from '@/lib/clinical';

type Pt = Inpatient & { pg_person_id: string | null; intern_person_id: string | null };
type Task = { id: string; admission_id: string | null; description: string; kind: string; status: string; due_on: string | null; assigned_person_id: string | null; closed_at: string | null };
type Ord = { id: string; admission_id: string; label: string; status: string; overdue: boolean; assigned_person_id: string | null; completed_at: string | null };

/** Morning allocation of patients to PGs and interns, a supervisor view of each person's work,
 *  printable daily work sheets and a monthly summary. The allocation stays until changed. */
export default function Allocation() {
  const s = useSession();
  const unitId = s.unit?.id;
  const can = s.can('work.allocate');
  const people = usePersonnel(unitId);
  const pgs = people.filter((p) => ['pg', 'senior_resident'].includes(p.category));
  const interns = people.filter((p) => p.category === 'intern');
  const [tab, setTab] = useState<'allocate' | 'people' | 'month'>(can ? 'allocate' : 'people');
  const [ward, setWard] = useState('');
  const [bulk, setBulk] = useState({ from: '', to: '', pg: '', intern: '' });
  const [sheet, setSheet] = useState<Person | null>(null);
  const [err, setErr] = useState(''); const [msg, setMsg] = useState('');

  const live = useLive(async () => {
    const today = todayIst();
    const since = new Date(`${today}T00:00:00+05:30`).toISOString();
    const [pts, wards, tasks, orders] = await Promise.all([
      must(supabase.from('v_inpatients').select('*').eq('unit_id', unitId!).order('ward_sort').order('bed_sort')),
      must(supabase.from('wards').select('id, code, name, kind, sort_order').eq('unit_id', unitId!).eq('active', true).order('sort_order')),
      must(supabase.from('care_tasks').select('id, admission_id, description, kind, status, due_on, assigned_person_id, closed_at').eq('unit_id', unitId!).or(`status.in.(open,in_progress),closed_at.gte.${since}`)),
      must(supabase.from('v_order_board').select('id, admission_id, label, status, overdue, assigned_person_id, completed_at').eq('unit_id', unitId!).or(`status.eq.active,completed_at.gte.${since}`)),
    ]);
    return { pts: pts as Pt[], wards: wards as Ward[], tasks: tasks as Task[], orders: orders as Ord[] };
  }, [...LIVE_TABLES, 'care_tasks', 'orders'], [unitId]);

  const d = live.data;
  const rank = (c: string) => { const i = WARD_BUTTONS.indexOf(c); return i < 0 ? 99 : i; };
  const wards = [...(d?.wards ?? [])].sort((a, z) => rank(a.code) - rank(z.code)).filter((w) => (d?.pts ?? []).some((p) => p.ward_id === w.id) || WARD_BUTTONS.includes(w.code));
  const curWard = ward || wards[0]?.id || '';
  const wardPts = (d?.pts ?? []).filter((p) => p.ward_id === curWard);
  const unbedded = (d?.pts ?? []).filter((p) => !p.ward_id);

  const allocate = async (p: Pt, pg: string | null, intern: string | null) => {
    setErr(''); setMsg('');
    const { error } = await supabase.rpc('set_allocation', { p_admission: p.admission_id, p_pg: pg || null, p_intern: intern || null });
    if (error) setErr(friendlyError(error)); else live.reload();
  };
  const applyBulk = async () => {
    const i = wardPts.findIndex((p) => p.admission_id === bulk.from), j = wardPts.findIndex((p) => p.admission_id === bulk.to);
    if (i < 0 || j < 0) { setErr('Choose the first and last bed.'); return; }
    const range = wardPts.slice(Math.min(i, j), Math.max(i, j) + 1);
    for (const p of range) {
      const { error } = await supabase.rpc('set_allocation', { p_admission: p.admission_id, p_pg: bulk.pg || p.pg_person_id, p_intern: bulk.intern || p.intern_person_id });
      if (error) { setErr(friendlyError(error)); return; }
    }
    setMsg(`${range.length} patient${range.length === 1 ? '' : 's'} allocated.`); live.reload();
  };

  const stats = useMemo(() => [...pgs, ...interns].map((person) => {
    const mine = (d?.pts ?? []).filter((p) => p.pg_person_id === person.id || p.intern_person_id === person.id);
    const ids = new Set(mine.map((p) => p.admission_id));
    const t = (d?.tasks ?? []).filter((x) => x.assigned_person_id === person.id);
    const o = (d?.orders ?? []).filter((x) => x.assigned_person_id === person.id || ids.has(x.admission_id));
    return { person, pts: mine, rounded: mine.filter((p) => p.rounds_today > 0).length,
      open: t.filter((x) => x.status === 'open' || x.status === 'in_progress'), overdue: t.filter((x) => (x.status === 'open' || x.status === 'in_progress') && x.due_on && x.due_on < todayIst()).length,
      doneToday: t.filter((x) => x.closed_at).length, ordersActive: o.filter((x) => x.status === 'active'), ordersOverdue: o.filter((x) => x.overdue).length };
  }), [d, pgs, interns]);

  if (sheet) {
    const st = stats.find((x) => x.person.id === sheet.id);
    return (
      <div className="stack">
        <div className="row no-print" style={{ gap: 6 }}><button onClick={() => window.print()}>Print / save PDF</button><button className="ghost" onClick={() => setSheet(null)}>Back</button></div>
        <div className="report">
          <div className="letterhead">
            <b>INDIRA GANDHI MEDICAL COLLEGE &amp; RESEARCH INSTITUTE, PUDUCHERRY</b>
            <span>Department of General Surgery · {s.unit?.name}</span>
            <h2>DAILY WORK SHEET · {sheet.full_name.toUpperCase()}</h2>
            <span>{todayLabel()}</span>
          </div>
          <section className="report-section"><h3>Patients · {st?.pts.length ?? 0}</h3>
            <div className="table-wrap"><table className="t report-table"><thead><tr><th>Bed</th><th>Patient</th><th>IP</th><th>Diagnosis</th><th>Round</th><th>Done</th></tr></thead>
              <tbody>{(st?.pts ?? []).map((p) => <tr key={p.admission_id}><td>{p.bed ?? '—'}</td><td>{p.full_name} ({p.age_years}/{p.sex})</td><td>{p.ip_number}</td><td>{p.diagnosis ?? ''}</td><td>{p.rounds_today ? 'Done' : 'Due'}</td><td></td></tr>)}</tbody></table></div></section>
          <section className="report-section"><h3>Tasks · {st?.open.length ?? 0}</h3>
            <div className="table-wrap"><table className="t report-table"><thead><tr><th>Task</th><th>Type</th><th>Due</th><th>Done</th></tr></thead>
              <tbody>{(st?.open ?? []).map((t) => <tr key={t.id}><td>{t.description}</td><td>{TASK_KIND[t.kind] ?? t.kind}</td><td>{t.due_on ? fmtDate(t.due_on) : ''}</td><td></td></tr>)}</tbody></table></div></section>
          <section className="report-section"><h3>Orders to carry out · {st?.ordersActive.length ?? 0}</h3>
            <div className="table-wrap"><table className="t report-table"><thead><tr><th>Patient</th><th>Order</th><th>Done</th></tr></thead>
              <tbody>{(st?.ordersActive ?? []).map((o) => <tr key={o.id}><td>{(d?.pts ?? []).find((p) => p.admission_id === o.admission_id)?.bed ?? ''} {(d?.pts ?? []).find((p) => p.admission_id === o.admission_id)?.full_name ?? ''}</td><td>{o.label}</td><td></td></tr>)}</tbody></table></div></section>
          <div className="report-foot">Generated {fmtDateTime(new Date().toISOString())} by {s.staff?.full_name} · Surgery Unit OS · Confidential patient information.</div>
        </div>
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="tabs">
        {can && <button className={tab === 'allocate' ? 'on' : ''} onClick={() => setTab('allocate')}>Allocate</button>}
        <button className={tab === 'people' ? 'on' : ''} onClick={() => setTab('people')}>Today by person</button>
        <button className={tab === 'month' ? 'on' : ''} onClick={() => setTab('month')}>This month</button>
      </div>
      {err && <div className="msg err">{err}</div>}
      {msg && <div className="msg ok small">{msg}</div>}
      {live.error && <div className="msg err">{live.error}</div>}
      {pgs.length + interns.length === 0 && <div className="msg info small">Add PGs and interns under More → Unit personnel first. <Link href="/personnel/">Open Unit personnel →</Link></div>}

      {tab === 'allocate' && can && (
        <>
          <p className="small muted" style={{ margin: 0 }}>Allocations stay until changed, so each morning only change what is different. New admissions come with the PG chosen on the admission form.</p>
          <div className="tabs">{wards.map((w) => <button key={w.id} className={curWard === w.id ? 'on' : ''} onClick={() => { setWard(w.id); setBulk({ from: '', to: '', pg: '', intern: '' }); }}>{wardShort(w.code, w.name)} · {(d?.pts ?? []).filter((p) => p.ward_id === w.id).length}</button>)}</div>
          {wardPts.length > 1 && (
            <div className="card stack" style={{ gap: 8 }}>
              <b className="small">Allocate several beds at once</b>
              <div className="grid g2">
                <select value={bulk.from} onChange={(e) => setBulk({ ...bulk, from: e.target.value })}><option value="">From bed</option>{wardPts.map((p) => <option key={p.admission_id} value={p.admission_id}>{p.bed}</option>)}</select>
                <select value={bulk.to} onChange={(e) => setBulk({ ...bulk, to: e.target.value })}><option value="">To bed</option>{wardPts.map((p) => <option key={p.admission_id} value={p.admission_id}>{p.bed}</option>)}</select>
                <select value={bulk.pg} onChange={(e) => setBulk({ ...bulk, pg: e.target.value })}><option value="">PG (unchanged)</option>{pgs.map((p) => <option key={p.id} value={p.id}>{p.full_name}</option>)}</select>
                <select value={bulk.intern} onChange={(e) => setBulk({ ...bulk, intern: e.target.value })}><option value="">Intern (unchanged)</option>{interns.map((p) => <option key={p.id} value={p.id}>{p.full_name}</option>)}</select>
              </div>
              <button disabled={!bulk.from || !bulk.to || (!bulk.pg && !bulk.intern)} onClick={applyBulk}>Apply to these beds</button>
            </div>
          )}
          <div className="mobile-list">
            {[...wardPts, ...(curWard === wards[0]?.id ? unbedded : [])].map((p) => (
              <div key={p.admission_id} className="mcard stack" style={{ gap: 6 }}>
                <div className="spread"><span><b>{p.bed ?? 'No bed'}</b> · {p.full_name}</span><span className={`badge ${p.rounds_today ? 'ok' : 'warn'}`}>{p.rounds_today ? 'Round done' : 'Round due'}</span></div>
                <div className="small muted">{p.diagnosis ?? '—'}</div>
                <div className="grid g2">
                  <select value={p.pg_person_id ?? ''} onChange={(e) => allocate(p, e.target.value, p.intern_person_id)} aria-label="PG"><option value="">PG —</option>{pgs.map((x) => <option key={x.id} value={x.id}>{x.full_name}</option>)}</select>
                  <select value={p.intern_person_id ?? ''} onChange={(e) => allocate(p, p.pg_person_id, e.target.value)} aria-label="Intern"><option value="">Intern —</option>{interns.map((x) => <option key={x.id} value={x.id}>{x.full_name}</option>)}</select>
                </div>
              </div>
            ))}
            {d && wardPts.length === 0 && <p className="muted">No patients in this ward.</p>}
          </div>
        </>
      )}

      {tab === 'people' && (
        <div className="mobile-list">
          {stats.map((x) => (
            <div key={x.person.id} className="mcard stack" style={{ gap: 6 }}>
              <div className="spread"><b>{x.person.full_name}</b><span className="small muted">{x.person.category === 'intern' ? 'Intern' : x.person.pg_year ? `PG${x.person.pg_year}` : 'Senior resident'}</span></div>
              <div className="row small" style={{ gap: 6 }}>
                <span className="badge navy">{x.pts.length} patients</span>
                <span className={`badge ${x.rounded === x.pts.length ? 'ok' : 'warn'}`}>Rounds {x.rounded}/{x.pts.length}</span>
                <span className="badge">{x.open.length} tasks open</span>
                {x.overdue > 0 && <span className="badge bad">{x.overdue} overdue</span>}
                <span className="badge ok">{x.doneToday} done today</span>
                <span className="badge">{x.ordersActive.length} orders</span>
                {x.ordersOverdue > 0 && <span className="badge bad">{x.ordersOverdue} orders overdue</span>}
              </div>
              {x.pts.filter((p) => !p.rounds_today).length > 0 && <div className="small muted">Round due: {x.pts.filter((p) => !p.rounds_today).map((p) => p.bed ?? p.full_name).join(', ')}</div>}
              <button className="ghost" style={{ alignSelf: 'flex-start', padding: '5px 10px' }} onClick={() => setSheet(x.person)}>Print work sheet</button>
            </div>
          ))}
        </div>
      )}

      {tab === 'month' && <MonthSummary people={[...pgs, ...interns]} />}
    </div>
  );
}

function MonthSummary({ people }: { people: Person[] }) {
  const s = useSession();
  const unitId = s.unit?.id;
  const [month, setMonth] = useState(todayIst().slice(0, 7));
  const q = useLive(async () => {
    const from = new Date(`${month}-01T00:00:00+05:30`); const to = new Date(from); to.setMonth(to.getMonth() + 1);
    const [r, t, o] = await Promise.all([
      must(supabase.from('ward_round_entries').select('entered_by').eq('unit_id', unitId!).gte('round_at', from.toISOString()).lt('round_at', to.toISOString())),
      must(supabase.from('care_tasks').select('closed_by').eq('unit_id', unitId!).gte('closed_at', from.toISOString()).lt('closed_at', to.toISOString())),
      must(supabase.from('orders').select('completed_by').eq('unit_id', unitId!).gte('completed_at', from.toISOString()).lt('completed_at', to.toISOString())),
    ]);
    const count = (rows: Record<string, string | null>[], k: string) => rows.reduce((m, x) => { const u = x[k]; if (u) m[u] = (m[u] ?? 0) + 1; return m; }, {} as Record<string, number>);
    return { rounds: count(r as Record<string, string | null>[], 'entered_by'), tasks: count(t as Record<string, string | null>[], 'closed_by'), orders: count(o as Record<string, string | null>[], 'completed_by') };
  }, ['ward_round_entries', 'care_tasks', 'orders'], [unitId, month]);
  return (
    <div className="stack">
      <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} style={{ maxWidth: 200 }} />
      <div className="table-wrap"><table className="t">
        <thead><tr><th>Name</th><th>Round notes</th><th>Tasks done</th><th>Orders done</th></tr></thead>
        <tbody>{people.map((p) => <tr key={p.id}><td>{p.full_name}{!p.user_id && <span className="small muted"> (no sign-in linked)</span>}</td>
          <td>{p.user_id ? q.data?.rounds[p.user_id] ?? 0 : '—'}</td><td>{p.user_id ? q.data?.tasks[p.user_id] ?? 0 : '—'}</td><td>{p.user_id ? q.data?.orders[p.user_id] ?? 0 : '—'}</td></tr>)}</tbody>
      </table></div>
      <p className="small muted" style={{ margin: 0 }}>Counts come from what each person saved in the app this month.</p>
    </div>
  );
}
