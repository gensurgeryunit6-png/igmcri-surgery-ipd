'use client';
import Link from 'next/link';
import { useSession } from '@/lib/session';
import { supabase } from '@/lib/supabase';
import { useLive, must } from '@/lib/data';
import { fmtDate } from '@/lib/format';
import { todayIst } from '@/lib/workflow';

/** The patient's path through the unit. Every screen belongs to one step; the bottom bar shows the five steps. */
export type Sub = { href: string; label: string; perm?: string };
export type Step = { key: string; label: string; icon: string; href: string; owns: string[]; subs: Sub[] };

export const STEPS: Step[] = [
  { key: 'opd', label: 'OPD', icon: 'opd', href: '/opd/', owns: ['/opd', '/patients', '/opd-visit'],
    subs: [{ href: '/opd/', label: 'OPD' }, { href: '/patients/', label: 'Find patient' }, { href: '/patients/?new=1', label: '+ New patient', perm: 'patient.write' }] },
  { key: 'admit', label: 'Admit', icon: 'addUser', href: '/admit/', owns: ['/admit'],
    subs: [] },
  { key: 'ward', label: 'Ward', icon: 'bed', href: '/wards/', owns: ['/wards', '/census', '/my-work', '/rounds', '/round', '/verify', '/lab-check', '/tasks', '/ai-drafts', '/allocation', '/patient', '/clinical'],
    subs: [{ href: '/wards/', label: 'Wards' }, { href: '/my-work/', label: 'My work' }, { href: '/rounds/', label: 'Rounds' },
      { href: '/verify/', label: 'Review rounds', perm: 'round.verify' }, { href: '/tasks/', label: 'Tasks' }, { href: '/lab-check/', label: 'Reports to check', perm: 'round.write' },
      { href: '/ai-drafts/', label: 'AI drafts' }, { href: '/allocation/', label: 'Allocation', perm: 'work.allocate' }, { href: '/census/', label: 'Census list' }] },
  { key: 'ot', label: 'OT', icon: 'ot', href: '/theatre/', owns: ['/theatre', '/waiting', '/booking', '/preop', '/ot', '/minor', '/endoscopy'],
    subs: [{ href: '/theatre/', label: 'Overview' }, { href: '/waiting/', label: 'Waiting lists' }, { href: '/preop/', label: 'Pre-op' },
      { href: '/ot/', label: 'Make OT list' }, { href: '/ot-today/', label: 'Today’s cases' }, { href: '/minor/', label: 'Minor register' }, { href: '/endoscopy/', label: 'Endoscopy' }] },
  { key: 'discharge', label: 'Discharge', icon: 'discharge', href: '/discharges/', owns: ['/discharges', '/discharge'],
    subs: [] },
];

export const stepOf = (path: string) => STEPS.find((st) => st.owns.some((p) => path === p || path.startsWith(p + '/')));

/** Row of the screens that belong to the current step, so related work is one tap apart. */
export function StepTabs({ path, search }: { path: string; search: string }) {
  const s = useSession();
  const st = stepOf(path);
  if (!st || st.subs.length < 2 || path === '/patient' || path === '/round' || path === '/booking') return null;
  const subs = st.subs.filter((x) => !x.perm || s.can(x.perm));
  const cur = path + '/' + (search ? '?' + search : '');
  const on = (h: string) => h.includes('?') ? cur === h : (path + '/' === h && !subs.some((x) => x.href.includes('?') && cur === x.href));
  return (
    <nav className="steptabs" aria-label={`${st.label} screens`}>
      {subs.map((x) => <Link key={x.href} href={x.href} className={on(x.href) ? 'on' : ''}>{x.label}</Link>)}
    </nav>
  );
}

type JourneyData = {
  adm: { id: string; status: string; admitted_at: string; discharged_at: string | null; planned_discharge_on: string | null; follow_up_on: string | null } | null;
  bookings: { id: string; list_type: string; status: string; planned_date: string | null; preop_ready: boolean }[];
  surgeries: { surgery_date: string }[];
  summary: { status: string } | null;
  opd: { visit_at: string } | null;
  roundsToday: number;
};

/** One line per patient showing where they are: OPD → Admitted → Ward → OT → Discharge → Follow-up, each linked to its screen. */
export function JourneyBar({ patientId, shown, onTab }: { patientId: string; shown: string; onTab: (t: string) => void }) {
  const today = todayIst();
  const q = useLive<JourneyData>(async () => {
    const [adm, bk, opd] = await Promise.all([
      must(supabase.from('admissions').select('id, status, admitted_at, discharged_at, planned_discharge_on, follow_up_on').eq('patient_id', patientId).order('admitted_at', { ascending: false }).limit(1)),
      must(supabase.from('surgery_waitlist').select('id, list_type, status, planned_date, preop_ready').eq('patient_id', patientId).neq('status', 'cancelled').order('created_at', { ascending: false }).limit(6)),
      must(supabase.from('opd_visits').select('visit_at').eq('patient_id', patientId).order('visit_at', { ascending: false }).limit(1)),
    ]);
    const a = (adm as JourneyData['adm'][])[0] ?? null;
    const [su, sm, rd] = a ? await Promise.all([
      must(supabase.from('surgeries').select('surgery_date').eq('admission_id', a.id).order('surgery_date')),
      must(supabase.from('discharge_summaries').select('status').eq('admission_id', a.id).limit(1)),
      must(supabase.from('ward_round_entries').select('id').eq('admission_id', a.id).gte('round_at', `${today}T00:00:00+05:30`)),
    ]) : [[], [], []];
    return { adm: a, bookings: bk as JourneyData['bookings'], surgeries: su as JourneyData['surgeries'], summary: (sm as { status: string }[])[0] ?? null,
      opd: (opd as { visit_at: string }[])[0] ?? null, roundsToday: (rd as unknown[]).length };
  }, ['admissions', 'surgery_waitlist', 'surgeries', 'discharge_summaries', 'ward_round_entries', 'opd_visits'], [patientId]);
  const d = q.data;
  if (!d) return null;
  const a = d.adm;
  const inWard = a?.status === 'admitted';
  const discharged = a && a.status !== 'admitted';
  const openBk = d.bookings.filter((b) => b.status !== 'completed');
  const lt = (t: string) => ({ major: 'Major OT', minor: 'Minor OT', endoscopy: 'Endoscopy', usg: 'USG' } as Record<string, string>)[t] ?? t;

  type S = { label: string; note: string; state: 'done' | 'now' | 'todo' | 'skip'; tab: string; href?: string };
  const steps: S[] = [
    { label: 'OPD', tab: 'registration', note: d.opd ? fmtDate(d.opd.visit_at) : 'No visit', state: d.opd ? 'done' : 'skip' },
    { label: 'Admission', tab: 'registration', note: a ? fmtDate(a.admitted_at) : 'Admit / book →', state: a ? 'done' : 'todo', href: a ? undefined : `/admit/?p=${patientId}&route=1` },
    { label: 'Ward', tab: 'rounds', note: inWard ? (d.roundsToday ? 'Round done today' : 'Round due today') : discharged ? 'Done' : '—', state: inWard ? (d.roundsToday ? 'done' : 'now') : discharged ? 'done' : 'todo' },
    { label: 'OT', tab: 'surgery', state: d.surgeries.length && !openBk.length ? 'done' : openBk.length ? 'now' : 'skip',
      note: openBk.length ? openBk.map((b) => `${lt(b.list_type)}: ${b.status === 'scheduled' && b.planned_date ? fmtDate(b.planned_date) : b.preop_ready ? 'ready' : 'work-up'}`).join(' · ')
        : d.surgeries.length ? `Operated ${fmtDate(d.surgeries[d.surgeries.length - 1].surgery_date)}` : 'Not booked' },
    { label: 'Discharge', tab: 'discharge', state: discharged ? 'done' : d.summary || (a?.planned_discharge_on && a.planned_discharge_on <= today) ? 'now' : 'todo',
      note: discharged ? fmtDate(a!.discharged_at!) : d.summary ? `Summary ${d.summary.status}` : a?.planned_discharge_on ? `Planned ${fmtDate(a.planned_discharge_on)}` : '—' },
    { label: 'Follow-up', tab: 'followup', state: discharged ? (a?.follow_up_on && a.follow_up_on < today ? 'now' : 'todo') : 'todo', note: a?.follow_up_on ? fmtDate(a.follow_up_on) : '—' },
  ];
  return (
    <div className="journey" role="list" aria-label="Patient journey">
      {steps.map((x, i) => {
        const inner = <><span className="jdot">{x.state === 'done' ? '✓' : i + 1}</span><b>{x.label}</b><small>{x.note}</small></>;
        const cls = `jstep ${x.state}${shown === x.tab && x.label !== 'OPD' ? ' sel' : ''}`;
        return x.href
          ? <Link role="listitem" key={x.label} href={x.href} className={cls}>{inner}</Link>
          : <button role="listitem" key={x.label} type="button" className={cls} onClick={() => onTab(x.tab)}>{inner}</button>;
      })}
    </div>
  );
}
