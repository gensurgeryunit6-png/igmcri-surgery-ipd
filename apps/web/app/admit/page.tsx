'use client';
import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useSession } from '@/lib/session';
import { supabase } from '@/lib/supabase';
import { PatientPicker, PatientStrip, loadPatient, type Pat } from '@/components/PatientPicker';
import { RouteForm } from '@/components/RouteForm';
import { useWardsFree, WardButtons } from '@/components/WardButtons';
import type { Dest } from '@/lib/clinical';

/** Admission form and one-step routing.
 *  /admit/            → 1. ward  2. patient (existing or new)  3. details filled in  4. planned procedure  5. save
 *  /admit/?p=<id>&route=1 → after registering a patient: tick Admit / Major OT / Minor OT / Emergency OT / Endoscopy. */
export default function AdmitPage() { return <Suspense><Admit /></Suspense>; }

function Admit() {
  const params = useSearchParams();
  const s = useSession();
  const routeOnly = params.get('route') === '1';
  const [p, setP] = useState<(Pat & { ip_number?: string | null }) | null>(null);
  const [admittedIp, setAdmittedIp] = useState<string | null>(null);
  const [ward, setWard] = useState('');
  const wards = useWardsFree(s.unit?.id);

  useEffect(() => { const id = params.get('p'); if (id) loadPatient(id).then(setP); }, [params]);
  useEffect(() => {
    if (!p) { setAdmittedIp(null); return; }
    supabase.from('admissions').select('ip_number').eq('patient_id', p.id).eq('status', 'admitted').maybeSingle()
      .then(({ data }) => setAdmittedIp((data as { ip_number: string } | null)?.ip_number ?? null));
  }, [p]);
  useEffect(() => {
    if (ward || !p || !wards.length) return;
    const want = p.sex === 'F' ? 'FSW' : 'MSW';
    const def = wards.find((w) => w.code === want && w.free > 0);
    if (def && !routeOnly) setWard(def.id);
  }, [p, wards, ward, routeOnly]);

  const d = params.get('d') as Dest | null;
  // Someone who can only admit (an intern) starts with Admit ticked, since it is the only choice they have.
  const initial: Dest[] = routeOnly ? (d ? [d] : (s.can('ipd.write') && !s.can('ot.prepare') ? ['admit'] : [])) : ['admit'];
  if (!s.can('ipd.write') && !s.can('ot.prepare')) return <p className="muted">Your role can view patients but not admit or book them.</p>;

  return (
    <div className="stack">
      {!routeOnly && (
        <div className="card stack" style={{ gap: 10 }}>
          <h3 style={{ margin: 0 }}>1 · Ward</h3>
          <WardButtons wards={wards} value={ward} onChange={setWard} showOther />
        </div>
      )}
      <div className="card stack" style={{ gap: 10 }}>
        <h3 style={{ margin: 0 }}>{routeOnly ? 'Patient' : '2 · Patient'}</h3>
        {p ? <PatientStrip p={{ ...p, ip_number: admittedIp }} onChange={() => setP(null)} /> : <PatientPicker onPick={setP} />}
        {p && admittedIp && !routeOnly && <div className="msg info small">Already admitted (IP {admittedIp}). You can still book OT or endoscopy below.</div>}
        {p && !admittedIp && routeOnly && s.can('ipd.write') && <div className="msg info small">Not admitted yet. Adding a patient doesn’t put them on the ward: tick <b>Admit</b>, choose the ward, enter the IP number and press Save.</div>}
      </div>
      {p && (
        <>
          <h3 style={{ margin: '4px 0 -6px' }}>{routeOnly ? 'Send to' : '3 · Details and destinations'}</h3>
          <RouteForm key={p.id + (routeOnly ? 'r' : 'a')} patient={p} initial={initial} ward={ward} hideWard={!routeOnly} admittedIp={admittedIp} />
        </>
      )}
    </div>
  );
}
