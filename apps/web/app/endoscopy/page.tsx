'use client';
import { useMemo, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useSession } from '@/lib/session';
import { supabase, friendlyError } from '@/lib/supabase';
import { useLive, must } from '@/lib/data';
import { usePersonnel } from '@/lib/personnel';
import { ageSex, fmtDate, fmtDateTime } from '@/lib/format';
import { todayIst, PRIORITY, type WaitRow } from '@/lib/workflow';
import { ENDO_TYPES } from '@/lib/clinical';

// Endoscopy planner: scheduling only. Findings, biopsies and reports stay in the separate EGD reporting system.
const TYPE_STYLE: Record<string, { bg: string; fg: string; icon: string }> = {
  ugi: { bg: 'var(--teal)', fg: '#fff', icon: '▲' },
  colonoscopy: { bg: 'var(--navy)', fg: '#fff', icon: '●' },
};
const typeOf = (r: WaitRow) => r.endo_type ?? (/colon/i.test(r.planned_procedure) ? 'colonoscopy' : 'ugi');
const isScheduled = (r: WaitRow) => ['waiting', 'scheduled'].includes(r.status) && !!r.planned_date;
const addDays = (d: string, n: number) => { const x = new Date(`${d}T12:00:00`); x.setDate(x.getDate() + n); return x.toLocaleDateString('en-CA'); };
const weekStart = (d: string) => { const x = new Date(`${d}T12:00:00`); const k = (x.getDay() + 6) % 7; return addDays(d, -k); };
const dayName = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });

function TypeChip({ r }: { r: WaitRow }) {
  const t = TYPE_STYLE[typeOf(r)];
  return <span className="badge" style={{ background: t.bg, color: t.fg }}>{t.icon} {ENDO_TYPES[typeOf(r)]}</span>;
}

export default function EndoscopyPlanner() {
  const s = useSession();
  const unitId = s.unit?.id;
  const can = s.can('ot.prepare');
  const [tab, setTab] = useState<'scheduled' | 'waiting' | 'calendar' | 'print' | 'history'>('scheduled');
  const [q, setQ] = useState('');
  const [typeF, setTypeF] = useState('');
  const [act, setAct] = useState<{ id: string; mode: 'reschedule' | 'edit' | 'cancel' } | null>(null);
  const [err, setErr] = useState('');
  const history = tab === 'history';

  const live = useLive(async () => (await must(supabase.from('v_waiting_list').select('*').eq('unit_id', unitId!).eq('list_type', 'endoscopy')
    .in('status', history ? ['completed', 'cancelled'] : ['waiting', 'scheduled', 'postponed']).order('planned_date', { ascending: true, nullsFirst: false }).limit(history ? 200 : 500))) as WaitRow[],
    ['surgery_waitlist'], [unitId, history]);

  const all = useMemo(() => (live.data ?? []).filter((r) => (!typeF || typeOf(r) === typeF) && (() => {
    const t = q.trim().toLowerCase();
    return !t || [r.full_name, r.uhid, r.ip_number, r.indication, r.pg_name].some((x) => x?.toLowerCase().includes(t));
  })()), [live.data, q, typeF]);
  const scheduled = all.filter(isScheduled).sort((a, b) => (a.planned_date ?? '').localeCompare(b.planned_date ?? '') || (a.day_order ?? 999) - (b.day_order ?? 999));
  const waiting = all.filter((r) => !isScheduled(r)).sort((a, b) => ({ emergency: 0, urgent: 1, routine: 2 } as Record<string, number>)[a.priority] - ({ emergency: 0, urgent: 1, routine: 2 } as Record<string, number>)[b.priority] || a.created_at.localeCompare(b.created_at));

  const status = async (id: string, st: string, reason?: string | null, date?: string | null, time?: string | null) => {
    setErr('');
    const { error } = await supabase.rpc('set_booking_status', { p_booking: id, p_status: st, p_reason: reason ?? null, p_date: date ?? null, p_time: time ?? null });
    if (error) setErr(friendlyError(error)); else { setAct(null); live.reload(); }
  };

  const rowActions = (r: WaitRow) => can && (
    <div className="row" style={{ gap: 4 }}>
      <button className="ghost" style={{ padding: '5px 9px' }} onClick={() => setAct({ id: r.id, mode: 'reschedule' })}>{r.planned_date ? 'Reschedule' : 'Schedule'}</button>
      <button className="ghost" style={{ padding: '5px 9px' }} onClick={() => setAct({ id: r.id, mode: 'edit' })}>Edit</button>
      {r.planned_date && <button className="teal" style={{ padding: '5px 9px' }} onClick={() => { if (confirm(`Mark ${r.full_name}'s ${ENDO_TYPES[typeOf(r)]} as completed?`)) status(r.id, 'completed'); }}>Completed</button>}
      <button className="ghost" style={{ padding: '5px 9px', color: 'var(--bad)' }} onClick={() => setAct({ id: r.id, mode: 'cancel' })}>Cancel</button>
    </div>
  );
  const card = (r: WaitRow, i?: number) => (
    <div key={r.id} className="mcard stack" style={{ gap: 6, borderLeft: `4px solid ${TYPE_STYLE[typeOf(r)].bg}` }}>
      <div className="spread"><b>{i != null ? `${i + 1}. ` : ''}{r.full_name}</b><span className="muted small">{ageSex(r.age_years, r.sex)}{r.ip_number ? ` · IP ${r.ip_number}` : ` · UHID ${r.uhid}`}</span></div>
      <div className="row small" style={{ gap: 6 }}>
        <TypeChip r={r} />
        {r.priority !== 'routine' && <span className="badge bad">{PRIORITY[r.priority]}</span>}
        <span className="badge">{r.status === 'completed' ? `Completed ${fmtDate(r.completed_on)}` : r.status === 'cancelled' ? 'Cancelled' : r.status === 'postponed' ? 'Postponed' : r.planned_date ? `${fmtDate(r.planned_date)}${r.planned_time ? ` · ${r.planned_time}` : ''}` : 'Not scheduled'}</span>
        {r.pg_name && <span className="badge">PG {r.pg_name}</span>}
      </div>
      <div className="small">{r.indication ?? <span className="muted">No indication entered</span>}{r.notes ? <span className="muted"> · {r.notes}</span> : null}</div>
      {r.status_reason && <div className="small muted">Reason: {r.status_reason}</div>}
      {!history && rowActions(r)}
      {act?.id === r.id && act.mode === 'reschedule' && <Reschedule r={r} onCancel={() => setAct(null)} onSave={(d, t) => status(r.id, 'scheduled', null, d, t)} onUnschedule={() => status(r.id, 'waiting')} />}
      {act?.id === r.id && act.mode === 'cancel' && <CancelForm onCancel={() => setAct(null)} onSave={(why) => status(r.id, 'cancelled', why)} />}
      {act?.id === r.id && act.mode === 'edit' && <EditForm r={r} onCancel={() => setAct(null)} onSaved={() => { setAct(null); live.reload(); }} />}
    </div>
  );

  return (
    <div className="stack">
      <div className="tabs no-print">
        {([['scheduled', `Scheduled · ${scheduled.length}`], ['waiting', `Waiting · ${waiting.length}`], ['calendar', 'Calendar'], ['print', 'Print list'], ['history', 'History']] as const).map(([k, l]) =>
          <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>)}
      </div>
      {s.can('ot.book') && tab !== 'history' && tab !== 'print' && <Link className="btn teal" href="/admit/?route=1&d=endoscopy">+ Add patient</Link>}
      {tab !== 'calendar' && tab !== 'print' && (
        <div className="row" style={{ flexWrap: 'nowrap', gap: 6 }}>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, UHID, IP, indication or PG" />
          <select value={typeF} onChange={(e) => setTypeF(e.target.value)} style={{ width: 140 }}><option value="">Both</option>{Object.entries(ENDO_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        </div>
      )}
      <div className="row small no-print" style={{ gap: 8 }}><span className="badge" style={{ background: TYPE_STYLE.ugi.bg, color: '#fff' }}>▲ UGI Scopy</span><span className="badge" style={{ background: TYPE_STYLE.colonoscopy.bg, color: '#fff' }}>● Colonoscopy</span></div>
      {err && <div className="msg err">{err}</div>}
      {live.error && <div className="msg err">{live.error}</div>}

      {tab === 'scheduled' && <ScheduledTable rows={scheduled} card={card} />}
      {tab === 'waiting' && (waiting.length ? <div className="mobile-list">{waiting.map((r) => card(r))}</div> : <p className="muted">No patient waiting to be scheduled.</p>)}
      {tab === 'history' && (all.length ? <div className="mobile-list">{all.map((r) => card(r))}</div> : <p className="muted">No completed or cancelled appointments yet.</p>)}
      {tab === 'calendar' && <Calendar rows={all.filter(isScheduled)} waiting={waiting} can={can} onMove={(id, d) => { const r = all.find((x) => x.id === id); return status(id, 'scheduled', null, d, r?.planned_time ?? null); }} onOpen={(id) => { setTab('scheduled'); setAct({ id, mode: 'reschedule' }); }} />}
      {tab === 'print' && <PrintList rows={all.filter(isScheduled)} onReorder={live.reload} />}
    </div>
  );
}

function ScheduledTable({ rows, card }: { rows: WaitRow[]; card: (r: WaitRow, i?: number) => ReactNode }) {
  if (!rows.length) return <p className="muted">Nothing scheduled. Schedule patients from the Waiting tab.</p>;
  const days = [...new Set(rows.map((r) => r.planned_date!))];
  return (
    <div className="stack" style={{ gap: 10 }}>
      {days.map((d) => (
        <div key={d} className="stack" style={{ gap: 6 }}>
          <b style={{ color: d === todayIst() ? 'var(--teal)' : 'var(--navy)' }}>{dayName(d)}{d === todayIst() ? ' · today' : ''}</b>
          <div className="mobile-list">{rows.filter((r) => r.planned_date === d).map((r, i) => card(r, i))}</div>
        </div>
      ))}
    </div>
  );
}

function Reschedule({ r, onSave, onCancel, onUnschedule }: { r: WaitRow; onSave: (d: string, t: string) => void; onCancel: () => void; onUnschedule: () => void }) {
  const [d, setD] = useState(r.planned_date ?? todayIst()); const [t, setT] = useState(r.planned_time ?? '');
  return (
    <div className="stack" style={{ gap: 6 }}>
      <div className="grid g2">
        <div className="field"><label>Date</label><input type="date" value={d} onChange={(e) => setD(e.target.value)} /></div>
        <div className="field"><label>Session / time</label><input value={t} onChange={(e) => setT(e.target.value)} placeholder="e.g. 9:00 AM" /></div>
      </div>
      <div className="row" style={{ gap: 4 }}>{['8:30 AM', '9:00 AM', '10:00 AM', '11:00 AM', '2:00 PM'].map((x) => <button key={x} type="button" className={t === x ? 'teal' : 'ghost'} style={{ padding: '4px 9px', fontWeight: 500 }} onClick={() => setT(x)}>{x}</button>)}</div>
      <div className="row" style={{ gap: 6 }}>
        <button disabled={!d} onClick={() => onSave(d, t)}>Save</button>
        {r.planned_date && <button className="ghost" onClick={onUnschedule}>Move back to waiting</button>}
        <button className="ghost" onClick={onCancel}>Close</button>
      </div>
    </div>
  );
}

function CancelForm({ onSave, onCancel }: { onSave: (r: string) => void; onCancel: () => void }) {
  const [r, setR] = useState('');
  return (
    <div className="row" style={{ flexWrap: 'nowrap', gap: 6 }}>
      <input value={r} onChange={(e) => setR(e.target.value)} placeholder="Reason for cancelling" autoFocus />
      <button className="danger" disabled={r.trim().length < 2} onClick={() => onSave(r)}>Confirm</button>
      <button className="ghost" onClick={onCancel}>Back</button>
    </div>
  );
}

function EditForm({ r, onSaved, onCancel }: { r: WaitRow; onSaved: () => void; onCancel: () => void }) {
  const s = useSession();
  const pgs = usePersonnel(s.unit?.id).filter((p) => ['pg', 'senior_resident'].includes(p.category));
  const [f, setF] = useState({ endo_type: typeOf(r), indication: r.indication ?? '', priority: r.priority, responsible_pg_person_id: r.responsible_pg_person_id ?? '', notes: r.notes ?? '' });
  const [err, setErr] = useState('');
  const save = async () => {
    const { error } = await supabase.from('surgery_waitlist').update({ endo_type: f.endo_type, planned_procedure: ENDO_TYPES[f.endo_type], indication: f.indication.trim() || null,
      priority: f.priority, responsible_pg_person_id: f.responsible_pg_person_id || null, notes: f.notes.trim() || null }).eq('id', r.id);
    if (error) setErr(friendlyError(error)); else onSaved();
  };
  return (
    <div className="stack" style={{ gap: 6 }}>
      <div className="row" style={{ gap: 6 }}>{Object.entries(ENDO_TYPES).map(([k, v]) => <button key={k} type="button" className={f.endo_type === k ? 'teal' : 'ghost'} onClick={() => setF({ ...f, endo_type: k })}>{v}</button>)}</div>
      <input value={f.indication} onChange={(e) => setF({ ...f, indication: e.target.value })} placeholder="Indication" />
      <div className="grid g2">
        <select value={f.priority} onChange={(e) => setF({ ...f, priority: e.target.value })}>{Object.entries(PRIORITY).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        <select value={f.responsible_pg_person_id} onChange={(e) => setF({ ...f, responsible_pg_person_id: e.target.value })}><option value="">Assigned PG —</option>{pgs.map((p) => <option key={p.id} value={p.id}>{p.full_name}</option>)}</select>
      </div>
      <input value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} placeholder="Remarks" />
      {err && <div className="msg err">{err}</div>}
      <div className="row" style={{ gap: 6 }}><button onClick={save}>Save</button><button className="ghost" onClick={onCancel}>Close</button></div>
    </div>
  );
}

/** Day / week / month calendar. Tap a patient to reschedule; on a computer, drag a patient to another day. */
function Calendar({ rows, waiting, can, onMove, onOpen }: { rows: WaitRow[]; waiting: WaitRow[]; can: boolean; onMove: (id: string, d: string) => void; onOpen: (id: string) => void }) {
  const [mode, setMode] = useState<'day' | 'week' | 'month'>('week');
  const [anchor, setAnchor] = useState(todayIst());
  const [over, setOver] = useState<string | null>(null);
  const days = useMemo(() => {
    if (mode === 'day') return [anchor];
    if (mode === 'week') { const w = weekStart(anchor); return Array.from({ length: 7 }, (_, i) => addDays(w, i)); }
    const first = `${anchor.slice(0, 8)}01`; const start = weekStart(first);
    return Array.from({ length: 42 }, (_, i) => addDays(start, i));
  }, [mode, anchor]);
  const step = (n: number) => setAnchor(mode === 'day' ? addDays(anchor, n) : mode === 'week' ? addDays(anchor, 7 * n)
    : (() => { const x = new Date(`${anchor.slice(0, 8)}15T12:00:00`); x.setMonth(x.getMonth() + n); return x.toLocaleDateString('en-CA'); })());
  const title = mode === 'month' ? new Date(`${anchor}T12:00:00`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })
    : mode === 'week' ? `${dayName(days[0])} – ${dayName(days[6])}` : dayName(anchor);
  const chip = (r: WaitRow) => (
    <button key={r.id} type="button" draggable={can} onDragStart={(e) => e.dataTransfer.setData('text/plain', r.id)} onClick={() => can && onOpen(r.id)}
      style={{ display: 'block', width: '100%', textAlign: 'left', background: TYPE_STYLE[typeOf(r)].bg, color: '#fff', border: 0, borderRadius: 4, padding: mode === 'month' ? '2px 4px' : '5px 7px', fontSize: mode === 'month' ? 11 : 12.5, fontWeight: 600, marginBottom: 3, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
      {TYPE_STYLE[typeOf(r)].icon} {r.planned_time && mode !== 'month' ? `${r.planned_time} · ` : ''}{r.full_name}
    </button>
  );
  const cell = (d: string) => {
    const list = rows.filter((r) => r.planned_date === d).sort((a, b) => (a.day_order ?? 999) - (b.day_order ?? 999));
    const outside = mode === 'month' && d.slice(5, 7) !== anchor.slice(5, 7);
    return (
      <div key={d} onDragOver={(e) => { if (can) { e.preventDefault(); setOver(d); } }} onDragLeave={() => setOver(null)}
        onDrop={(e) => { e.preventDefault(); setOver(null); const id = e.dataTransfer.getData('text/plain'); if (id) onMove(id, d); }}
        style={{ border: '1px solid var(--line)', borderRadius: 6, padding: 5, minHeight: mode === 'month' ? 70 : mode === 'week' ? 90 : 160, background: over === d ? 'var(--teal-soft)' : d === todayIst() ? '#f3f8fb' : outside ? '#fafbfc' : '#fff', opacity: outside ? 0.6 : 1 }}>
        <div className="small" style={{ fontWeight: 700, color: d === todayIst() ? 'var(--teal)' : 'var(--navy)', marginBottom: 3 }}>{mode === 'month' ? Number(d.slice(8)) : dayName(d)}{list.length ? <span className="muted" style={{ fontWeight: 500 }}> · {list.length}</span> : ''}</div>
        {list.map(chip)}
      </div>
    );
  };
  return (
    <div className="stack" style={{ gap: 10 }}>
      <div className="tabs">{(['day', 'week', 'month'] as const).map((m) => <button key={m} className={mode === m ? 'on' : ''} onClick={() => setMode(m)}>{m[0].toUpperCase() + m.slice(1)}</button>)}</div>
      <div className="spread">
        <button className="ghost" style={{ padding: '6px 12px' }} onClick={() => step(-1)} aria-label="Previous">‹</button>
        <b>{title}</b>
        <span className="row" style={{ gap: 4 }}><button className="ghost" style={{ padding: '6px 10px' }} onClick={() => setAnchor(todayIst())}>Today</button><button className="ghost" style={{ padding: '6px 12px' }} onClick={() => step(1)} aria-label="Next">›</button></span>
      </div>
      {mode === 'month' && <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0,1fr))', gap: 3 }} className="small muted">{['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((x) => <div key={x} style={{ textAlign: 'center' }}>{x}</div>)}</div>}
      <div style={{ display: 'grid', gap: 3, gridTemplateColumns: mode === 'month' ? 'repeat(7, minmax(0,1fr))' : mode === 'week' ? 'repeat(auto-fill, minmax(130px, 1fr))' : '1fr' }}>
        {days.map(cell)}
      </div>
      <p className="small muted" style={{ margin: 0 }}>Tap a patient to change the date. On a computer you can also drag a patient to another day{waiting.length ? ', or drag a waiting patient onto a day' : ''}.</p>
      {can && waiting.length > 0 && (
        <div className="card stack hide-mobile" style={{ gap: 4 }}>
          <b className="small">Waiting — drag onto a day</b>
          {waiting.map((r) => (
            <div key={r.id} draggable onDragStart={(e) => e.dataTransfer.setData('text/plain', r.id)} className="small" style={{ cursor: 'grab', borderLeft: `4px solid ${TYPE_STYLE[typeOf(r)].bg}`, padding: '3px 8px', background: '#fafbfc' }}>
              {r.full_name} · {ENDO_TYPES[typeOf(r)]}{r.priority !== 'routine' ? ` · ${PRIORITY[r.priority]}` : ''}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Printable daily list: date, serial number, patient, age/sex, IP, indication, procedure, assigned PG. Reorder before printing. */
function PrintList({ rows, onReorder }: { rows: WaitRow[]; onReorder: () => void }) {
  const s = useSession();
  const [d, setD] = useState(todayIst());
  const [err, setErr] = useState('');
  const list = rows.filter((r) => r.planned_date === d).sort((a, b) => (a.day_order ?? 999) - (b.day_order ?? 999) || (a.planned_time ?? '').localeCompare(b.planned_time ?? ''));
  const move = async (i: number, dir: -1 | 1) => {
    const ids = list.map((r) => r.id); const j = i + dir; if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    const { error } = await supabase.rpc('set_day_order', { p_bookings: ids });
    if (error) setErr(friendlyError(error)); else onReorder();
  };
  return (
    <div className="stack">
      <div className="row no-print" style={{ flexWrap: 'nowrap', gap: 6 }}>
        <input type="date" value={d} onChange={(e) => setD(e.target.value)} />
        <button disabled={!list.length} onClick={() => window.print()}>Print / save PDF</button>
      </div>
      {err && <div className="msg err no-print">{err}</div>}
      <div className="report">
        <div className="letterhead">
          <b>INDIRA GANDHI MEDICAL COLLEGE &amp; RESEARCH INSTITUTE, PUDUCHERRY</b>
          <span>Department of General Surgery · {s.unit?.name}</span>
          <h2>ENDOSCOPY LIST</h2>
          <span>{fmtDate(d)} · {list.length} patient{list.length === 1 ? '' : 's'}</span>
        </div>
        {list.length === 0 ? <p className="muted small">No patient scheduled for this date.</p> : (
          <div className="table-wrap"><table className="t report-table">
            <thead><tr><th>No</th><th>Patient</th><th>Age/Sex</th><th>IP No</th><th>Indication</th><th>Procedure</th><th>Time</th><th>Assigned PG</th><th className="no-print">Order</th></tr></thead>
            <tbody>{list.map((r, i) => (
              <tr key={r.id}><td>{i + 1}</td><td>{r.full_name}</td><td>{ageSex(r.age_years, r.sex)}</td><td>{r.ip_number ?? `UHID ${r.uhid}`}</td>
                <td>{r.indication ?? ''}</td><td>{ENDO_TYPES[typeOf(r)]}</td><td>{r.planned_time ?? ''}</td><td>{r.pg_name ?? ''}</td>
                <td className="no-print"><button className="ghost" style={{ padding: '1px 7px' }} onClick={() => move(i, -1)} aria-label="Move up">↑</button> <button className="ghost" style={{ padding: '1px 7px' }} onClick={() => move(i, 1)} aria-label="Move down">↓</button></td></tr>
            ))}</tbody>
          </table></div>
        )}
        <div className="report-foot">Generated {fmtDateTime(new Date().toISOString())} by {s.staff?.full_name} · Surgery Unit OS · Confidential patient information.</div>
      </div>
    </div>
  );
}
