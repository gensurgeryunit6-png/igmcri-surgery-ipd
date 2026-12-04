'use client';
import { IconChip } from '@/components/Icon';
import Link from 'next/link';
import { useSession } from '@/lib/session';
import { supabase } from '@/lib/supabase';
import { useLive, must } from '@/lib/data';
import { fmtDate } from '@/lib/format';
import { todayIst } from '@/lib/workflow';

type Pt = { full_name: string; uhid: string; age_years: number | null; sex: string } | null;
type Adm = { id: string; patient_id: string; ip_number: string; status: string; admitted_at: string; discharged_at: string | null; planned_discharge_on: string | null;
  follow_up_on: string | null; patient: Pt; summary: { status: string }[] };

/** Discharge step: who is going home, whose summary is unfinished, who is due for follow-up. */
export default function Discharges() {
  const s = useSession();
  const unitId = s.unit?.id;
  const today = todayIst();
  const since = new Date(Date.now() - 30 * 864e5).toISOString();
  const sel = 'id, patient_id, ip_number, status, admitted_at, discharged_at, planned_discharge_on, follow_up_on, patient:patients(full_name, uhid, age_years, sex), summary:discharge_summaries(status)';
  const q = useLive(async () => {
    const [inp, out] = await Promise.all([
      must(supabase.from('admissions').select(sel).eq('unit_id', unitId!).eq('status', 'admitted')),
      must(supabase.from('admissions').select(sel).eq('unit_id', unitId!).neq('status', 'admitted').gte('discharged_at', since).order('discharged_at', { ascending: false })),
    ]);
    return { inp: inp as unknown as Adm[], out: out as unknown as Adm[] };
  }, ['admissions', 'discharge_summaries'], [unitId]);

  const sum = (a: Adm) => a.summary?.[0]?.status ?? null;
  const going = (q.data?.inp ?? []).filter((a) => (a.planned_discharge_on && a.planned_discharge_on <= addDays(today, 1)) || sum(a))
    .sort((a, z) => (a.planned_discharge_on ?? '9') .localeCompare(z.planned_discharge_on ?? '9'));
  const out = q.data?.out ?? [];
  const noFinal = out.filter((a) => sum(a) !== 'final');
  const follow = out.filter((a) => a.follow_up_on).sort((a, z) => a.follow_up_on!.localeCompare(z.follow_up_on!));

  const Row = ({ a, right }: { a: Adm; right: React.ReactNode }) => (
    <div className="mcard spread" style={{ alignItems: 'center', gap: 10 }}>
      <Link href={`/patient/?id=${a.patient_id}&tab=discharge`} style={{ color: 'inherit', minWidth: 0 }}>
        <b>{a.patient?.full_name}</b> <span className="small muted">{a.patient?.age_years ?? '?'}/{a.patient?.sex} · IP {a.ip_number}</span>
      </Link>
      <span style={{ flexShrink: 0 }}>{right}</span>
    </div>
  );

  return (
    <div className="stack">
      {q.error && <div className="msg err">{q.error}</div>}
      <div className="card stack" style={{ gap: 8 }}>
        <div className="row" style={{ gap: 10, flexWrap: 'nowrap' }}><IconChip name="discharge" size={20} box={38} /><h3 style={{ margin: 0 }}>1 · Going home (today / tomorrow)</h3></div>
        <p className="small muted" style={{ margin: 0 }}>Set a planned discharge date on the patient’s Discharge tab to list them here.</p>
        {!going.length && <p className="muted small" style={{ margin: 0 }}>No planned discharges.</p>}
        <div className="mobile-list">{going.map((a) => <Row key={a.id} a={a} right={
          <Link className="btn teal" style={{ padding: '6px 10px' }} href={`/discharge/?a=${a.id}`}>{sum(a) ? `Summary (${sum(a)})` : 'Write summary'}</Link>} />)}</div>
      </div>
      <div className="card stack" style={{ gap: 8 }}>
        <div className="row" style={{ gap: 10, flexWrap: 'nowrap' }}><IconChip name="summary" size={20} box={38} /><h3 style={{ margin: 0 }}>2 · Discharged, summary not final</h3></div>
        {!noFinal.length && <p className="muted small" style={{ margin: 0 }}>All summaries of the last 30 days are final.</p>}
        <div className="mobile-list">{noFinal.map((a) => <Row key={a.id} a={a} right={
          <Link className="btn ghost" style={{ padding: '6px 10px' }} href={`/discharge/?a=${a.id}`}>{sum(a) ? 'Finish' : 'Write'} · {fmtDate(a.discharged_at!)}</Link>} />)}</div>
      </div>
      <div className="card stack" style={{ gap: 8 }}>
        <div className="row" style={{ gap: 10, flexWrap: 'nowrap' }}><IconChip name="followUp" size={20} box={38} /><h3 style={{ margin: 0 }}>3 · Follow-up</h3></div>
        {!follow.length && <p className="muted small" style={{ margin: 0 }}>No follow-up dates set for patients discharged in the last 30 days.</p>}
        <div className="mobile-list">{follow.map((a) => <Row key={a.id} a={a} right={
          <Link className={`btn ${a.follow_up_on! <= today ? 'teal' : 'ghost'}`} style={{ padding: '6px 10px' }} href={`/opd-visit/?p=${a.patient_id}&t=post_op`}>
            {a.follow_up_on! < today ? 'Overdue ' : a.follow_up_on === today ? 'Today ' : ''}{fmtDate(a.follow_up_on!)}</Link>} />)}</div>
      </div>
    </div>
  );
}

function addDays(d: string, n: number) { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); }
