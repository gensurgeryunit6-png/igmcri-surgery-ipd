'use client';
import Link from 'next/link';
import { useState } from 'react';
import { useSession } from '@/lib/session';
import { supabase } from '@/lib/supabase';
import { useLive, must, LIVE_TABLES, type Bed, type Inpatient, type Ward } from '@/lib/data';
import { todayLabel } from '@/lib/format';
import { WARD_BUTTONS, wardShort } from '@/lib/clinical';

export default function WardBoard() {
  const s = useSession();
  const unitId = s.unit?.id;
  const [pick, setPick] = useState<string>('');
  const [showEmpty, setShowEmpty] = useState(false);
  const q = useLive(async () => {
    const [w, b, p] = await Promise.all([
      must(supabase.from('wards').select('id, code, name, kind, sort_order').eq('unit_id', unitId!).eq('active', true).order('sort_order')),
      must(supabase.from('ward_beds').select('id, ward_id, label, sort_order, active').eq('unit_id', unitId!).eq('active', true).order('sort_order')),
      must(supabase.from('v_inpatients').select('*').eq('unit_id', unitId!)),
    ]);
    return { wards: w as Ward[], beds: b as Bed[], pts: p as Inpatient[] };
  }, LIVE_TABLES, [unitId]);

  const byBed = new Map((q.data?.pts ?? []).filter((p) => p.bed_id).map((p) => [p.bed_id!, p]));
  const rank = (c: string) => { const i = WARD_BUTTONS.indexOf(c); return i < 0 ? 99 : i; };
  const allWards = [...(q.data?.wards ?? [])].sort((a, z) => rank(a.code) - rank(z.code) || a.sort_order - z.sort_order);
  const count = (id: string) => (q.data?.pts ?? []).filter((p) => p.ward_id === id).length;
  // The four admission wards always show; other wards only when someone is in them.
  const tabs = allWards.filter((w) => WARD_BUTTONS.includes(w.code) || count(w.id) > 0);
  const only = pick || tabs[0]?.id || 'all';
  const wards = allWards.filter((w) => only === 'all' || w.id === only);

  return (
    <div className="stack">
      <div className="tabs">
        {tabs.map((w) => <button key={w.id} className={only === w.id ? 'on' : ''} onClick={() => setPick(w.id)}>{wardShort(w.code, w.name)} · {count(w.id)}</button>)}
        <button className={only === 'all' ? 'on' : ''} onClick={() => setPick('all')}>All · {(q.data?.pts ?? []).length}</button>
      </div>
      <div className="spread">
        <span className="muted small">{todayLabel()} · tap a patient to open the dashboard</span>
        {s.can('ipd.write') && <Link className="btn teal" href="/admit/" style={{ padding: '6px 12px' }}>+ Admit</Link>}
      </div>
      {q.error && <div className="msg err">{q.error}</div>}
      {wards.map((w) => {
        const beds = (q.data?.beds ?? []).filter((b) => b.ward_id === w.id);
        const occ = beds.filter((b) => byBed.has(b.id));
        const done = occ.filter((b) => byBed.get(b.id)!.rounds_today > 0).length;
        return (
          <div key={w.id} className="card stack">
            <div className="spread">
              <h2 style={{ margin: 0 }}>{wardShort(w.code, w.name)}</h2>
              <div className="row small" style={{ gap: 6 }}>
                <span className="badge navy">{occ.length} admitted · {beds.length - occ.length} free</span>
                <span className={`badge ${done === occ.length ? 'ok' : 'warn'}`}>Rounds {done} / {occ.length}</span>
              </div>
            </div>
            <div className="beds">
              {!occ.length && <div className="muted small" style={{ gridColumn: '1 / -1' }}>No patients admitted in this ward.</div>}
              {(showEmpty ? beds : occ).map((b) => {
                const p = byBed.get(b.id);
                if (!p) return <div key={b.id} className="bed empty"><div className="bl">{b.label}</div>Vacant</div>;
                const crit = p.last_status === 'critical';
                return (
                  <Link key={b.id} href={`/patient/?id=${p.patient_id}&tab=dashboard`} className={`bed ${crit ? 'crit' : ''} ${p.rounds_today ? '' : 'pending'}`}>
                    <div className="spread"><span className="bl">{b.label}</span>{p.postop_day != null && <span className="badge teal">POD {p.postop_day}</span>}</div>
                    <div style={{ fontWeight: 600, lineHeight: 1.25 }}>{p.full_name}</div>
                    <div className="muted">{p.age_years ?? '?'} / {p.sex}</div>
                    <div style={{ display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{p.diagnosis ?? <span className="muted">No diagnosis yet</span>}</div>
                    <div className="bedflow">
                      <span className={p.rounds_today ? 'ok' : 'due'}>{p.rounds_today ? '✓ Round' : 'Round due'}</span>
                      {p.awaiting_surgery && <span className={p.preop_ready ? 'ok' : 'due'}>{p.surgery_planned_on ? `OT ${p.surgery_planned_on.slice(8, 10)}/${p.surgery_planned_on.slice(5, 7)}` : p.preop_ready ? 'OT ready' : 'Pre-op'}</span>}
                      {!!p.pending_tests && <span>{p.pending_tests} tests</span>}
                      {p.planned_discharge_on && <span className="go">Home {p.planned_discharge_on.slice(8, 10)}/{p.planned_discharge_on.slice(5, 7)}</span>}
                    </div>
                  </Link>
                );
              })}
            </div>
          </div>
        );
      })}
      <button className="ghost small" style={{ alignSelf: 'flex-start' }} onClick={() => setShowEmpty(!showEmpty)}>{showEmpty ? 'Hide empty beds' : 'Show empty beds too'}</button>
      {(q.data?.pts ?? []).some((p) => !p.bed_id) && (
        <div className="card"><h2>Admitted without a bed</h2>
          {(q.data?.pts ?? []).filter((p) => !p.bed_id).map((p) => <div key={p.admission_id}><Link href={`/patient/?id=${p.patient_id}`}>{p.full_name}</Link> · IP {p.ip_number}</div>)}
        </div>
      )}
    </div>
  );
}
