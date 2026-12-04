'use client';
import { IconChip } from '@/components/Icon';
import Link from 'next/link';
import { useSession } from '@/lib/session';
import { supabase } from '@/lib/supabase';
import { useLive, must } from '@/lib/data';
import { todayIst } from '@/lib/workflow';
import { OPD_MINOR_OT_URL } from '@/components/Modules';

type W = { list_type: string; priority: string; status: string; preop_ready: boolean; planned_date: string | null; completed_on: string | null; updated_at: string };
type L = { service: string; list_date: string; ot_cases: { status: string }[] };

/** OT step: every booking moves Waiting → Work-up done → On a list → Today → Done. Each number opens the screen where that work is done. */
export default function OtOverview() {
  const s = useSession();
  const unitId = s.unit?.id;
  const today = todayIst();
  const weekAgo = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
  const q = useLive(async () => {
    const [w, l] = await Promise.all([
      must(supabase.from('surgery_waitlist').select('list_type, priority, status, preop_ready, planned_date, completed_on, updated_at').eq('unit_id', unitId!)
        .or(`status.in.(waiting,postponed,scheduled),and(status.eq.completed,updated_at.gte.${weekAgo})`)),
      must(supabase.from('ot_lists').select('service, list_date, ot_cases(status)').eq('unit_id', unitId!).gte('list_date', weekAgo)),
    ]);
    return { w: w as W[], l: l as L[] };
  }, ['surgery_waitlist', 'ot_lists', 'ot_cases'], [unitId]);

  const services = [
    { key: 'emergency', icon: 'ot', label: 'Emergency OT', sub: 'emergency bookings', match: (x: W) => x.list_type === 'major' && x.priority === 'emergency', svc: 'major', wait: '/waiting/?s=major', list: '/ot/?s=major', today: '/ot-today/?s=major' },
    { key: 'major', icon: 'otList', label: 'Major OT', sub: 'elective and urgent', match: (x: W) => x.list_type === 'major' && x.priority !== 'emergency', svc: 'major', wait: '/waiting/?s=major', list: '/ot/?s=major', today: '/ot-today/?s=major' },
    { key: 'minor', icon: 'minor', label: 'Minor OT', sub: 'local anaesthesia cases', match: (x: W) => x.list_type === 'minor', svc: 'minor', wait: '/minor/', list: '/ot/?s=minor', today: '/ot-today/?s=minor' },
    { key: 'endoscopy', icon: 'scope', label: 'Endoscopy', sub: 'scheduling only', match: (x: W) => x.list_type === 'endoscopy', svc: 'endoscopy', wait: '/endoscopy/', list: '/endoscopy/', today: '/endoscopy/' },
  ];
  const w = q.data?.w ?? [];
  const todayCases = (svc: string) => (q.data?.l ?? []).filter((l) => l.service === svc && l.list_date === today)
    .reduce((n, l) => n + l.ot_cases.filter((c) => c.status === 'planned').length, 0);
  const doneWeek = (svc: string) => (q.data?.l ?? []).filter((l) => l.service === svc).reduce((n, l) => n + l.ot_cases.filter((c) => c.status === 'done').length, 0);

  return (
    <div className="stack">
      <p className="small muted" style={{ margin: 0 }}>Each booking moves left to right. Tap a number to open the list where that work is done.</p>
      {q.error && <div className="msg err">{q.error}</div>}
      {services.map((sv) => {
        const mine = w.filter(sv.match);
        const open = mine.filter((x) => x.status === 'waiting' || x.status === 'postponed');
        const workup = open.filter((x) => !x.preop_ready).length;
        const ready = open.filter((x) => x.preop_ready).length;
        const listed = mine.filter((x) => x.status === 'scheduled' && (x.planned_date ?? '') > today).length;
        const tdy = sv.key === 'endoscopy' ? mine.filter((x) => x.status === 'scheduled' && x.planned_date === today).length : sv.key === 'emergency' ? null : todayCases(sv.svc);
        const done = sv.key === 'endoscopy' ? mine.filter((x) => x.status === 'completed').length : sv.key === 'emergency' ? mine.filter((x) => x.status === 'completed').length : doneWeek(sv.svc);
        return (
          <div key={sv.key} className="card stack" style={{ gap: 8 }}>
            <div className="spread"><div className="row" style={{ gap: 10, flexWrap: 'nowrap' }}><IconChip name={sv.icon} size={20} box={38} /><div><b>{sv.label}</b><div className="small muted">{sv.sub}</div></div></div>
              {s.can('ot.prepare') && <Link className="small" href="/admit/">+ Book</Link>}</div>
            <div className="stages">
              <Link className={`stage${workup ? ' hot' : ''}`} href={sv.key === 'minor' || sv.key === 'endoscopy' ? sv.wait : '/preop/'}><b>{workup}</b><span>Work-up pending</span></Link>
              <Link className="stage" href={sv.wait}><b>{ready}</b><span>Ready to list</span></Link>
              <Link className="stage" href={sv.list}><b>{listed}</b><span>On a coming list</span></Link>
              <Link className="stage" href={sv.today}><b>{tdy ?? '–'}</b><span>Today</span></Link>
              <Link className="stage" href={sv.today}><b>{done}</b><span>Done (7 days)</span></Link>
            </div>
          </div>
        );
      })}
      <div className="row small" style={{ gap: 14 }}>
        <Link href="/waiting/">All waiting lists</Link><Link href="/ot/?s=usg">USG lists</Link>
        <a href={OPD_MINOR_OT_URL} target="_blank" rel="noopener">OPD minor OT ↗</a>
      </div>
    </div>
  );
}
