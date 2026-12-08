'use client';
import { useEffect, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useSession } from '@/lib/session';
import { supabase, friendlyError } from '@/lib/supabase';
import { usePersonnel, lastPick, savePick } from '@/lib/personnel';
import { nowLocalInput, istInputToIso } from '@/lib/format';
import { LATERALITY } from '@/lib/workflow';
import { DESTINATIONS, ENDO_TYPES, wardShort, type Dest } from '@/lib/clinical';
import { useWardsFree, WardButtons } from './WardButtons';
import type { Pat } from './PatientPicker';

type Result = { admission_id: string | null; bed_label: string | null; booking_ids: string[]; bookings_skipped?: number };

/** Send one patient to several places at once: Admit, Major OT, Minor OT, Emergency OT, Endoscopy.
 *  Shared details (diagnosis, procedure) are typed once; everything is saved together or not at all. */
export function RouteForm({ patient, initial, ward: wardProp, hideWard, admittedIp, onDone }: {
  patient: Pat; initial: Dest[]; ward?: string; hideWard?: boolean; admittedIp?: string | null;
  onDone?: (r: Result) => void;
}) {
  const s = useSession();
  const people = usePersonnel(s.unit?.id);
  const consultants = people.filter((x) => ['unit_chief', 'consultant', 'assistant_professor'].includes(x.category));
  const pgs = people.filter((x) => ['pg', 'senior_resident'].includes(x.category));
  const wards = useWardsFree(s.unit?.id);
  // Booking OT or endoscopy needs ot.book (interns included since Dec 8); making OT lists stays ot.prepare.
  const canBook = s.can('ot.book');
  const canAdmit = s.can('ipd.write');
  const [dest, setDest] = useState<Set<Dest>>(new Set(initial.filter((d) =>
    d === 'admit' ? canAdmit && !admittedIp : canBook)));
  const [f, setF] = useState({
    diagnosis: '', procedure: '', laterality: '', phone: '',
    ward: wardProp ?? '', ip: '', at: nowLocalInput(), consultant: '', pg: '',
    anaesthesia: '', major_priority: 'routine', major_date: '',
    minor_site: '', minor_procedure: '', minor_date: '',
    endo_type: 'ugi', endo_indication: '', endo_date: '', endo_time: '', endo_priority: 'routine', endo_pg: '',
  });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Result | null>(null);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  useEffect(() => { if (wardProp !== undefined) setF((c) => ({ ...c, ward: wardProp })); }, [wardProp]);

  // Diagnosis and planned procedure from the patient's latest record, editable.
  useEffect(() => {
    (async () => {
      const [dx, bk, adm] = await Promise.all([
        supabase.from('admissions').select('planned_procedure, diagnoses(description, created_at)').eq('patient_id', patient.id).order('admitted_at', { ascending: false }).limit(1).maybeSingle(),
        supabase.from('surgery_waitlist').select('diagnosis, planned_procedure, created_at').eq('patient_id', patient.id).order('created_at', { ascending: false }).limit(1).maybeSingle(),
        supabase.from('opd_visits').select('diagnosis, created_at').eq('patient_id', patient.id).order('created_at', { ascending: false }).limit(1).maybeSingle(),
      ]);
      type D = { description: string; created_at: string };
      const a = dx.data as { planned_procedure: string | null; diagnoses: D[] } | null;
      const lastDx = (a?.diagnoses ?? []).sort((x, y) => y.created_at.localeCompare(x.created_at))[0]?.description;
      const b = bk.data as { diagnosis: string | null; planned_procedure: string } | null;
      const o = adm.data as { diagnosis: string | null } | null;
      setF((c) => ({ ...c, diagnosis: c.diagnosis || lastDx || b?.diagnosis || o?.diagnosis || '', procedure: c.procedure || a?.planned_procedure || b?.planned_procedure || '' }));
    })();
  }, [patient.id]);

  useEffect(() => {
    if (!people.length) return;
    setF((c) => ({ ...c,
      consultant: c.consultant || (consultants.some((x) => x.id === lastPick('consultant')) ? lastPick('consultant') : ''),
      pg: c.pg || (pgs.some((x) => x.id === lastPick('pg')) ? lastPick('pg') : '') }));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [people.length]);

  const toggle = (d: Dest) => {
    const n = new Set(dest);
    if (n.has(d)) n.delete(d); else {
      n.add(d);
      if (d === 'major') n.delete('emergency');
      if (d === 'emergency') n.delete('major');
    }
    setDest(n);
  };
  const has = (d: Dest) => dest.has(d);
  const anyBooking = has('major') || has('minor') || has('emergency') || has('endoscopy');
  const needsPhone = anyBooking && !patient.phone;

  const save = async (e: FormEvent) => {
    e.preventDefault(); setErr('');
    if (!dest.size) { setErr('Tick at least one: Admit, Major OT, Minor OT, Emergency OT or Endoscopy.'); return; }
    if (has('admit') && !f.ward) { setErr('Choose the ward.'); return; }
    if ((has('major') || has('emergency')) && !f.procedure.trim()) { setErr('Enter the planned procedure.'); return; }
    if (has('minor') && !(f.minor_procedure.trim() || f.procedure.trim())) { setErr('Enter the Minor OT procedure.'); return; }
    if (has('endoscopy') && !f.endo_indication.trim()) { setErr('Enter the indication for endoscopy.'); return; }
    const bookings: Record<string, unknown>[] = [];
    if (has('major') || has('emergency')) bookings.push({ list_type: 'major', priority: has('emergency') ? 'emergency' : f.major_priority,
      planned_procedure: f.procedure, diagnosis: f.diagnosis, laterality: f.laterality, planned_date: has('emergency') ? new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) : f.major_date,
      anaesthesia_plan: f.anaesthesia, responsible_pg_person_id: f.pg });
    if (has('minor')) bookings.push({ list_type: 'minor', priority: 'routine', planned_procedure: f.minor_procedure || f.procedure,
      diagnosis: f.diagnosis, site_of_lesion: f.minor_site, planned_date: f.minor_date, anaesthesia_plan: 'LA', responsible_pg_person_id: f.pg });
    if (has('endoscopy')) bookings.push({ list_type: 'endoscopy', priority: f.endo_priority, endo_type: f.endo_type,
      planned_procedure: ENDO_TYPES[f.endo_type], indication: f.endo_indication, diagnosis: f.diagnosis,
      planned_date: f.endo_date, planned_time: f.endo_time, responsible_pg_person_id: f.endo_pg || f.pg });
    const payload = {
      phone: f.phone,
      admit: has('admit') ? { ip_number: f.ip.trim(), ward_id: f.ward, admitted_at: istInputToIso(f.at),
        admission_type: has('emergency') ? 'emergency' : 'elective', diagnosis: f.diagnosis, planned_procedure: f.procedure,
        consultant_person: f.consultant, pg_person: f.pg } : null,
      bookings,
    };
    setBusy(true);
    const { data, error } = await supabase.rpc('route_patient', { p_patient: patient.id, p_unit: s.unit!.id, p: payload });
    setBusy(false);
    if (error) { setErr(friendlyError(error)); return; }
    savePick('consultant', f.consultant); savePick('pg', f.pg);
    const r = data as Result; setDone(r); onDone?.(r);
  };

  if (done) {
    const wardName = wards.find((w) => w.id === f.ward);
    return (
      <div className="card stack">
        <div className="msg ok"><b>Saved.</b> {patient.full_name} is now on:</div>
        {!!done.bookings_skipped && <div className="msg info">The OT or endoscopy booking was not saved, because your role can’t book. Ask a PG to add it.</div>}
        <ul style={{ margin: 0, paddingLeft: 20 }}>
          {has('admit') && <li>Inpatient census · {wardName ? wardShort(wardName.code, wardName.name) : 'ward'}{done.bed_label ? ` · bed ${done.bed_label}` : ''}</li>}
          {!done.bookings_skipped && <>
            {has('major') && <li>Major OT waiting list</li>}
            {has('emergency') && <li>Major OT waiting list · <b>emergency</b></li>}
            {has('minor') && <li>Minor OT register</li>}
            {has('endoscopy') && <li>Endoscopy planner · waiting to be scheduled</li>}
          </>}
        </ul>
        <div className="row" style={{ gap: 6 }}>
          <Link className="btn teal" href={`/patient/?id=${patient.id}`}>Open patient dashboard</Link>
          {has('admit') && <Link className="btn ghost" href="/wards/">Ward board</Link>}
          {!done.bookings_skipped && <>
            {(has('major') || has('emergency')) && <Link className="btn ghost" href="/waiting/?s=major">Major OT list</Link>}
            {has('minor') && <Link className="btn ghost" href="/minor/">Minor OT register</Link>}
            {has('endoscopy') && <Link className="btn ghost" href="/endoscopy/">Endoscopy planner</Link>}
          </>}
        </div>
      </div>
    );
  }

  return (
    <form className="card stack" onSubmit={save}>
      <div>
        <label>Send this patient to (tick all that apply)</label>
        <div className="grid g2" style={{ gap: 8 }}>
          {DESTINATIONS.map((d) => {
            const noRole = d.k === 'admit' ? !canAdmit : !canBook;
            const off = (d.k === 'admit' && !!admittedIp) || noRole;
            return (
              <button key={d.k} type="button" disabled={off} className={has(d.k) ? 'teal' : 'ghost'} onClick={() => toggle(d.k)}
                style={{ textAlign: 'left', padding: '10px 12px', display: 'flex', gap: 10, alignItems: 'center' }}>
                <span style={{ width: 22, height: 22, borderRadius: 5, border: '2px solid currentColor', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: 'none' }}>{has(d.k) ? '✓' : ''}</span>
                <span><span style={{ display: 'block' }}>{d.label}</span><span style={{ fontSize: 11.5, fontWeight: 500, opacity: .8 }}>{d.k === 'admit' && admittedIp ? `Already admitted · IP ${admittedIp}` : noRole ? (d.k === 'admit' ? 'Your role can’t admit' : 'A PG adds this booking') : d.hint}</span></span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="grid g2">
        <div className="field"><label>Diagnosis</label><input value={f.diagnosis} onChange={set('diagnosis')} placeholder="e.g. Acute appendicitis" /></div>
        <div className="field"><label className={has('major') || has('emergency') ? 'req' : ''}>Planned procedure</label><input value={f.procedure} onChange={set('procedure')} placeholder="e.g. Lap appendicectomy" /></div>
      </div>
      {needsPhone && <div className="field"><label className="req">Mobile number</label><input required value={f.phone} onChange={set('phone')} inputMode="tel" placeholder="Needed to call the patient for the procedure" /></div>}

      {has('admit') && (
        <fieldset className="stack" style={{ border: '1px solid var(--line)', borderRadius: 8, padding: 12, gap: 10 }}>
          <legend className="small" style={{ fontWeight: 700, color: 'var(--navy)', padding: '0 6px' }}>Admission</legend>
          {!hideWard && <WardButtons wards={wards} value={f.ward} onChange={(id) => setF({ ...f, ward: id })} showOther />}
          <div className="grid g2">
            <div className="field"><label className="req">IP number</label><input required value={f.ip} onChange={set('ip')} /></div>
            <div className="field"><label className="req">Date and time</label><input type="datetime-local" required value={f.at} onChange={set('at')} /></div>
            <div className="field"><label>Consultant</label><select value={f.consultant} onChange={set('consultant')}><option value="">—</option>
              {consultants.map((c) => <option key={c.id} value={c.id}>{c.full_name}</option>)}</select></div>
            <div className="field"><label>Assigned PG</label><select value={f.pg} onChange={set('pg')}><option value="">—</option>
              {pgs.map((c) => <option key={c.id} value={c.id}>{c.full_name}{c.pg_year ? ` · PG${c.pg_year}` : ''}</option>)}</select></div>
          </div>
          <p className="small muted" style={{ margin: 0 }}>The next free bed in the ward is given automatically.{has('emergency') ? ' Admission type: emergency.' : ''}</p>
        </fieldset>
      )}

      {(has('major') || has('emergency')) && (
        <fieldset className="stack" style={{ border: '1px solid var(--line)', borderRadius: 8, padding: 12, gap: 10 }}>
          <legend className="small" style={{ fontWeight: 700, color: has('emergency') ? 'var(--bad)' : 'var(--navy)', padding: '0 6px' }}>{has('emergency') ? 'Emergency OT' : 'Major OT'}</legend>
          <div className="row" style={{ gap: 6 }}>
            {['SA', 'GA'].map((x) => <button key={x} type="button" className={f.anaesthesia === x ? 'teal' : 'ghost'} onClick={() => setF({ ...f, anaesthesia: f.anaesthesia === x ? '' : x })}>{x}</button>)}
            <span className="small muted">Anaesthesia</span>
          </div>
          <div className="grid g2">
            <div className="field"><label>Side</label><select value={f.laterality} onChange={set('laterality')}><option value="">—</option>
              {Object.entries(LATERALITY).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
            {!has('emergency') && <>
              <div className="field"><label>Priority</label><select value={f.major_priority} onChange={set('major_priority')}><option value="routine">Routine</option><option value="urgent">Urgent</option></select></div>
              <div className="field"><label>Planned date</label><input type="date" value={f.major_date} onChange={set('major_date')} /></div>
            </>}
          </div>
        </fieldset>
      )}

      {has('minor') && (
        <fieldset className="stack" style={{ border: '1px solid var(--line)', borderRadius: 8, padding: 12, gap: 10 }}>
          <legend className="small" style={{ fontWeight: 700, color: 'var(--navy)', padding: '0 6px' }}>Minor OT (local anaesthesia)</legend>
          <div className="grid g2">
            <div className="field"><label>Site of lesion</label><input value={f.minor_site} onChange={set('minor_site')} placeholder="e.g. Left forearm" /></div>
            <div className="field"><label>Procedure</label><input value={f.minor_procedure} onChange={set('minor_procedure')} placeholder={f.procedure || 'e.g. Excision biopsy'} /></div>
            <div className="field"><label>Planned date</label><input type="date" value={f.minor_date} onChange={set('minor_date')} /></div>
          </div>
        </fieldset>
      )}

      {has('endoscopy') && (
        <fieldset className="stack" style={{ border: '1px solid var(--line)', borderRadius: 8, padding: 12, gap: 10 }}>
          <legend className="small" style={{ fontWeight: 700, color: 'var(--navy)', padding: '0 6px' }}>Endoscopy</legend>
          <div className="row" style={{ gap: 6 }}>
            {Object.entries(ENDO_TYPES).map(([k, v]) => <button key={k} type="button" className={f.endo_type === k ? 'teal' : 'ghost'} onClick={() => setF({ ...f, endo_type: k })}>{v}</button>)}
          </div>
          <div className="field"><label className="req">Indication</label><input value={f.endo_indication} onChange={set('endo_indication')} placeholder="e.g. Dyspepsia, upper GI bleed" /></div>
          <div className="grid g2">
            <div className="field"><label>Priority</label><select value={f.endo_priority} onChange={set('endo_priority')}><option value="routine">Routine</option><option value="urgent">Urgent</option><option value="emergency">Emergency</option></select></div>
            <div className="field"><label>Assigned PG</label><select value={f.endo_pg} onChange={set('endo_pg')}><option value="">—</option>
              {pgs.map((c) => <option key={c.id} value={c.id}>{c.full_name}</option>)}</select></div>
          </div>
          <p className="small muted" style={{ margin: 0 }}>The patient goes to the planner’s waiting list. Give a date there, or schedule now:</p>
          <div className="grid g2">
            <div className="field"><label>Date (optional)</label><input type="date" value={f.endo_date} onChange={set('endo_date')} /></div>
            <div className="field"><label>Session / time</label><input value={f.endo_time} onChange={set('endo_time')} placeholder="e.g. 9:00 AM" /></div>
          </div>
        </fieldset>
      )}

      {err && <div className="msg err">{err}</div>}
      <button className="teal" disabled={busy || !dest.size} style={{ padding: '12px 14px' }}>{busy ? 'Saving…' : `Save${dest.size ? ` (${dest.size})` : ''}`}</button>
    </form>
  );
}
