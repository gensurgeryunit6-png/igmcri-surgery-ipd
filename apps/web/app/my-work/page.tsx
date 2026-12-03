'use client';
import Link from 'next/link';
import { useState } from 'react';
import { useSession } from '@/lib/session';
import { supabase, friendlyError } from '@/lib/supabase';
import { useLive, must, LIVE_TABLES, type Inpatient } from '@/lib/data';
import { fmtDate, todayLabel } from '@/lib/format';
import { todayIst, TASK_KIND } from '@/lib/workflow';
import { OrderList } from '@/components/Orders';
import { ENDO_TYPES, type OrderRow } from '@/lib/clinical';

type Pt = Inpatient & { pg_person_id: string | null; intern_person_id: string | null; pg_name: string | null; intern_name: string | null };
type Task = { id: string; admission_id: string | null; kind: string; description: string; status: string; due_on: string | null };
type Duty = { id: string; kind: string; label: string; when: string };

/** "My work today" for each PG / intern: allocated patients (round due / done), tasks, orders and OT / endoscopy duties. */
export default function MyWork() {
  const s = useSession();
  const unitId = s.unit?.id;
  const me = s.session?.user.id;
  const [err, setErr] = useState('');
  const live = useLive(async () => {
    const today = todayIst();
    const [people, settings] = await Promise.all([
      must(supabase.from('unit_personnel').select('id, full_name').eq('unit_id', unitId!).eq('user_id', me!)),
      must(supabase.from('unit_settings').select('round_due_hour').eq('unit_id', unitId!).maybeSingle()),
    ]);
    const mine = (people as { id: string; full_name: string }[]);
    const ids = mine.map((x) => x.id);
    if (!ids.length) return { linked: false, pts: [], tasks: [], orders: [], duties: [], due: 10 };
    const [pts, tasks, endo, cases] = await Promise.all([
      must(supabase.from('v_inpatients').select('*').eq('unit_id', unitId!).or(`pg_person_id.in.(${ids.join(',')}),intern_person_id.in.(${ids.join(',')})`).order('ward_sort').order('bed_sort')),
      must(supabase.from('care_tasks').select('id, admission_id, kind, description, status, due_on').eq('unit_id', unitId!).in('assigned_person_id', ids).in('status', ['open', 'in_progress']).order('due_on', { nullsFirst: false })),
      must(supabase.from('v_waiting_list').select('id, full_name, endo_type, planned_time, planned_procedure').eq('unit_id', unitId!).eq('list_type', 'endoscopy').in('responsible_pg_person_id', ids).eq('planned_date', today).in('status', ['waiting', 'scheduled'])),
      must(supabase.from('ot_cases').select('id, procedure, surgeon, assistants, status, list:ot_lists!inner(service, list_date, ot_room)').eq('unit_id', unitId!).eq('list.list_date', today).eq('status', 'planned')),
    ]);
    const myPts = pts as Pt[];
    const admIds = myPts.map((p) => p.admission_id);
    const orders = (await must(supabase.from('v_order_board').select('*').eq('unit_id', unitId!).eq('status', 'active')
      .or(`assigned_person_id.in.(${ids.join(',')})${admIds.length ? `,admission_id.in.(${admIds.join(',')})` : ''}`))) as OrderRow[];
    const names = mine.map((m) => m.full_name.toLowerCase().replace(/^dr\.?\s*/, ''));
    const duties: Duty[] = [
      ...(endo as { id: string; full_name: string; endo_type: string | null; planned_time: string | null }[]).map((e) => ({ id: e.id, kind: 'Endoscopy', label: `${e.full_name} · ${ENDO_TYPES[e.endo_type ?? 'ugi']}`, when: e.planned_time ?? 'today' })),
      ...(cases as unknown as { id: string; procedure: string; surgeon: string | null; assistants: string | null; list: { service: string; ot_room: string | null } }[])
        .filter((c) => names.some((n) => n && `${c.surgeon ?? ''} ${c.assistants ?? ''}`.toLowerCase().includes(n)))
        .map((c) => ({ id: c.id, kind: c.list.service === 'minor' ? 'Minor OT' : 'Major OT', label: c.procedure, when: c.list.ot_room ?? 'today' })),
    ];
    return { linked: true, pts: myPts, tasks: tasks as Task[], orders, duties, due: (settings as { round_due_hour: number } | null)?.round_due_hour ?? 10 };
  }, [...LIVE_TABLES, 'care_tasks', 'orders', 'ot_cases'], [unitId, me]);

  const d = live.data;
  const hour = Number(new Date().toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hour12: false }));
  const late = d ? hour >= d.due : false;
  const pending = (d?.pts ?? []).filter((p) => !p.rounds_today);
  const today = todayIst();
  const setTask = async (id: string, st: string) => {
    setErr(''); const { error } = await supabase.rpc('set_task_status', { p_task: id, p_status: st });
    if (error) setErr(friendlyError(error)); else live.reload();
  };

  if (d && !d.linked) return (
    <div className="card stack">
      <h3 style={{ margin: 0 }}>My work today</h3>
      <p className="small" style={{ margin: 0 }}>Your sign-in is not linked to a name in Unit personnel yet, so no patients or tasks can be allocated to you.</p>
      <p className="small muted" style={{ margin: 0 }}>Ask the Unit Chief or a faculty member to link your account under More → Unit personnel.</p>
    </div>
  );

  return (
    <div className="stack">
      <div className="spread"><span className="small muted">{todayLabel()}{d ? ` · rounds due by ${String(d.due).padStart(2, '0')}:00` : ''}</span>
        {s.can('work.allocate') && <Link className="btn ghost" href="/allocation/" style={{ padding: '6px 12px' }}>Allocation</Link>}</div>
      <div className="grid g3">
        <div className={`stat ${late && pending.length ? 'alert' : ''}`}><div className="n">{pending.length}/{d?.pts.length ?? '–'}</div><div className="l">Rounds due</div></div>
        <div className={`stat ${(d?.tasks ?? []).some((t) => t.due_on && t.due_on < today) ? 'alert' : ''}`}><div className="n">{d?.tasks.length ?? '–'}</div><div className="l">My tasks</div></div>
        <div className={`stat ${(d?.orders ?? []).some((o) => o.overdue) ? 'alert' : ''}`}><div className="n">{d?.orders.length ?? '–'}</div><div className="l">Orders to carry out</div></div>
      </div>
      {err && <div className="msg err">{err}</div>}
      {live.error && <div className="msg err">{live.error}</div>}

      <div className="card stack" style={{ gap: 6 }}>
        <h3 style={{ margin: 0 }}>My patients · {d?.pts.length ?? '…'}</h3>
        {d?.pts.length === 0 && <p className="muted small" style={{ margin: 0 }}>No patients allocated to you today.</p>}
        {(d?.pts ?? []).map((p) => (
          <div key={p.admission_id} className="spread" style={{ borderBottom: '1px solid #edf0f4', padding: '6px 0' }}>
            <Link href={`/patient/?id=${p.patient_id}&tab=dashboard`} style={{ color: 'inherit', minWidth: 0, flex: 1 }}>
              <b>{p.bed ?? 'No bed'}</b> · {p.full_name} <span className="small muted">· {p.diagnosis ?? '—'}</span>
              {p.open_tasks > 0 && <span className="badge warn" style={{ marginLeft: 6 }}>{p.open_tasks} task{p.open_tasks > 1 ? 's' : ''}</span>}
            </Link>
            {p.rounds_today ? <span className="badge ok">Round done</span>
              : <Link className={`btn ${late ? 'danger' : 'teal'}`} style={{ padding: '5px 10px', ...(late ? { background: '#fff' } : {}) }} href={`/round/?a=${p.admission_id}`}>{late ? 'Round overdue' : 'Write round'}</Link>}
          </div>
        ))}
      </div>

      <div className="card stack" style={{ gap: 6 }}>
        <h3 style={{ margin: 0 }}>My tasks · {d?.tasks.length ?? '…'}</h3>
        {d?.tasks.length === 0 && <p className="muted small" style={{ margin: 0 }}>No open tasks.</p>}
        {(d?.tasks ?? []).map((t) => {
          const overdue = !!t.due_on && t.due_on < today;
          return (
            <div key={t.id} className="spread" style={{ borderBottom: '1px solid #edf0f4', padding: '6px 0' }}>
              <span style={{ minWidth: 0, flex: 1 }}>{t.description} <span className="small muted">· {TASK_KIND[t.kind] ?? t.kind}{t.due_on ? ` · due ${fmtDate(t.due_on)}` : ''}</span>
                {overdue && <span className="badge bad" style={{ marginLeft: 6 }}>Overdue</span>}</span>
              {s.can('task.update') && <button className="teal" style={{ padding: '5px 10px' }} onClick={() => setTask(t.id, 'done')}>Done</button>}
            </div>
          );
        })}
      </div>

      <div className="card stack" style={{ gap: 6 }}>
        <h3 style={{ margin: 0 }}>Orders for my patients · {d?.orders.length ?? '…'}</h3>
        <OrderList orders={d?.orders ?? []} mode="active" onChanged={live.reload} />
      </div>

      <div className="card stack" style={{ gap: 6 }}>
        <h3 style={{ margin: 0 }}>OT and endoscopy today</h3>
        {(d?.duties ?? []).length === 0 ? <p className="muted small" style={{ margin: 0 }}>No OT or endoscopy duty listed under your name today.</p>
          : d!.duties.map((x) => <div key={x.id} className="small"><span className="badge navy">{x.kind}</span> {x.label} <span className="muted">· {x.when}</span></div>)}
      </div>
    </div>
  );
}
