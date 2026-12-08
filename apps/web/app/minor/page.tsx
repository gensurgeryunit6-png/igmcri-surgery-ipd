'use client';
import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useSession } from '@/lib/session';
import { supabase, friendlyError } from '@/lib/supabase';
import { useLive, must } from '@/lib/data';
import { ageSex, fmtDate, fmtDateTime, todayLabel } from '@/lib/format';
import { todayIst, BOOKING_STATUS, type WaitRow } from '@/lib/workflow';
import { BookingChecklist, uploadClinicalFile } from '@/components/BookingChecks';

type Row = WaitRow & { checks_done: number; checks_total: number; photo?: string | null };
const VIEWS = { listed: ['waiting', 'scheduled', 'postponed'], done: ['completed'], cancelled: ['cancelled'] } as const;

/** Minor OT – local case register: patients for local-anaesthesia procedures, their pre-op checklist,
 *  pre-op photograph, completion, and a printable day list. */
export default function MinorRegister() {
  const s = useSession();
  const unitId = s.unit?.id;
  const can = s.can('ot.prepare');
  const [view, setView] = useState<keyof typeof VIEWS>('listed');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [printDate, setPrintDate] = useState(todayIst());
  const [printing, setPrinting] = useState(false);
  const [withPhotos, setWithPhotos] = useState(false);
  const [err, setErr] = useState('');

  const live = useLive(async () => {
    const rows = (await must(supabase.from('v_waiting_list').select('*').eq('unit_id', unitId!).eq('list_type', 'minor')
      .in('status', VIEWS[view] as unknown as string[]).order('planned_date', { ascending: view === 'listed', nullsFirst: false }).limit(view === 'listed' ? 300 : 150))) as WaitRow[];
    const ids = rows.map((r) => r.id);
    const [checks, docs] = await Promise.all([
      ids.length ? must(supabase.from('booking_checks').select('booking_id, status').eq('kind', 'minor').in('booking_id', ids)) : Promise.resolve([]),
      rows.length ? must(supabase.from('documents').select('patient_id, storage_path, created_at').eq('kind', 'photo').in('patient_id', [...new Set(rows.map((r) => r.patient_id))]).order('created_at', { ascending: false })) : Promise.resolve([]),
    ]);
    const c = checks as { booking_id: string; status: string }[];
    const latest = new Map<string, string>();
    (docs as { patient_id: string; storage_path: string }[]).forEach((d) => { if (!latest.has(d.patient_id)) latest.set(d.patient_id, d.storage_path); });
    const paths = [...latest.values()];
    const signed = paths.length ? (await supabase.storage.from('clinical-files').createSignedUrls(paths, 3600)).data ?? [] : [];
    const urlOf = new Map(paths.map((p, i) => [p, signed[i]?.signedUrl ?? null]));
    return rows.map((r) => ({ ...r, checks_done: c.filter((x) => x.booking_id === r.id && x.status === 'done').length,
      checks_total: c.filter((x) => x.booking_id === r.id).length || 6, photo: latest.has(r.patient_id) ? urlOf.get(latest.get(r.patient_id)!) : null })) as Row[];
  }, ['surgery_waitlist', 'booking_checks', 'documents'], [unitId, view]);

  const rows = useMemo(() => (live.data ?? []).filter((r) => {
    const t = q.trim().toLowerCase();
    return !t || [r.full_name, r.uhid, r.ip_number, r.planned_procedure, r.diagnosis, r.site_of_lesion].some((x) => x?.toLowerCase().includes(t));
  }), [live.data, q]);
  const dayList = useMemo(() => rows.filter((r) => r.planned_date === printDate)
    .sort((a, b) => (a.day_order ?? 999) - (b.day_order ?? 999) || a.created_at.localeCompare(b.created_at)), [rows, printDate]);

  const setStatus = async (id: string, status: string, reason?: string, date?: string) => {
    setErr('');
    const { error } = await supabase.rpc('set_booking_status', { p_booking: id, p_status: status, p_reason: reason ?? null, p_date: date ?? null });
    if (error) setErr(friendlyError(error)); else { setOpen(null); live.reload(); }
  };
  const move = async (i: number, dir: -1 | 1) => {
    const ids = dayList.map((r) => r.id); const j = i + dir; if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    const { error } = await supabase.rpc('set_day_order', { p_bookings: ids });
    if (error) setErr(friendlyError(error)); else live.reload();
  };

  if (printing) return (
    <div className="stack">
      <div className="row no-print" style={{ gap: 6 }}>
        <button onClick={() => window.print()}>Print / save PDF</button>
        <label style={{ display: 'flex', gap: 6, alignItems: 'center', margin: 0, color: 'var(--ink)' }}><input type="checkbox" style={{ width: 18, height: 18 }} checked={withPhotos} onChange={(e) => setWithPhotos(e.target.checked)} />Include photographs</label>
        <button className="ghost" onClick={() => setPrinting(false)}>Back</button>
      </div>
      <div className="report">
        <div className="letterhead">
          <b>INDIRA GANDHI MEDICAL COLLEGE &amp; RESEARCH INSTITUTE, PUDUCHERRY</b>
          <span>Department of General Surgery · {s.unit?.name}</span>
          <h2>MINOR OT LIST (LOCAL ANAESTHESIA)</h2>
          <span>{fmtDate(printDate)} · {dayList.length} case{dayList.length === 1 ? '' : 's'}</span>
        </div>
        <div className="table-wrap"><table className="t report-table">
          <thead><tr><th>No</th><th>Patient</th><th>Age/Sex</th><th>IP / UHID</th><th>Diagnosis</th><th>Site</th><th>Procedure</th>{withPhotos && <th>Photo</th>}<th>Checklist</th></tr></thead>
          <tbody>{dayList.map((r, i) => (
            <tr key={r.id}><td>{i + 1}</td><td>{r.full_name}</td><td>{ageSex(r.age_years, r.sex)}</td><td>{r.ip_number ? `IP ${r.ip_number}` : `UHID ${r.uhid}`}</td>
              <td>{r.diagnosis ?? ''}</td><td>{r.site_of_lesion ?? ''}</td><td>{r.planned_procedure}</td>
              {withPhotos && <td>{r.photo ? <img src={r.photo} alt="" style={{ width: 70, height: 70, objectFit: 'cover' }} /> : ''}</td>}
              <td>{r.checks_done === r.checks_total ? 'Complete' : `${r.checks_done}/${r.checks_total}`}</td></tr>
          ))}</tbody>
        </table></div>
        <div className="report-foot">Generated {fmtDateTime(new Date().toISOString())} by {s.staff?.full_name} · Surgery Unit OS · Confidential patient information.</div>
      </div>
    </div>
  );

  return (
    <div className="stack">
      <div className="tabs">
        <button className={view === 'listed' ? 'on' : ''} onClick={() => setView('listed')}>Listed</button>
        <button className={view === 'done' ? 'on' : ''} onClick={() => setView('done')}>Completed</button>
        <button className={view === 'cancelled' ? 'on' : ''} onClick={() => setView('cancelled')}>Cancelled</button>
      </div>
      {s.can('ot.book') && <Link className="btn teal" href="/admit/?route=1&d=minor">+ Add patient (inpatient or new local case)</Link>}
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, UHID, IP number, procedure or site" />
      {view === 'listed' && (
        <div className="card stack" style={{ gap: 8 }}>
          <div className="spread"><b>Day list</b><span className="small muted">{todayLabel().split(',')[0]}</span></div>
          <div className="row" style={{ flexWrap: 'nowrap', gap: 6 }}>
            <input type="date" value={printDate} onChange={(e) => setPrintDate(e.target.value)} />
            <button disabled={!dayList.length} onClick={() => setPrinting(true)}>Print list ({dayList.length})</button>
          </div>
          {dayList.map((r, i) => (
            <div key={r.id} className="spread small" style={{ borderBottom: '1px solid #edf0f4', padding: '4px 0' }}>
              <span>{i + 1}. <b>{r.full_name}</b> · {r.planned_procedure}{r.site_of_lesion ? ` · ${r.site_of_lesion}` : ''}</span>
              {can && <span className="row" style={{ gap: 4 }}><button className="ghost" style={{ padding: '2px 9px' }} onClick={() => move(i, -1)} aria-label="Move up">↑</button><button className="ghost" style={{ padding: '2px 9px' }} onClick={() => move(i, 1)} aria-label="Move down">↓</button></span>}
            </div>
          ))}
          {!dayList.length && <p className="small muted" style={{ margin: 0 }}>No patient planned for this date. Give a planned date on a patient below.</p>}
        </div>
      )}
      {err && <div className="msg err">{err}</div>}
      {live.error && <div className="msg err">{live.error}</div>}
      {live.data && rows.length === 0 && <p className="muted">No patients here.</p>}
      <div className="mobile-list">
        {rows.map((r) => (
          <div key={r.id} className="mcard stack" style={{ gap: 6 }}>
            <button type="button" className="ghost" onClick={() => setOpen(open === r.id ? null : r.id)} style={{ border: 0, padding: 0, textAlign: 'left', fontWeight: 400, background: 'transparent', display: 'flex', gap: 10 }}>
              {r.photo ? <img src={r.photo} alt="" style={{ width: 54, height: 54, objectFit: 'cover', borderRadius: 8, flex: 'none' }} /> : <span style={{ width: 54, height: 54, borderRadius: 8, background: '#eef1f5', flex: 'none' }} />}
              <span style={{ minWidth: 0, flex: 1 }}>
                <span className="spread"><b>{r.full_name}</b><span className="muted small">{ageSex(r.age_years, r.sex)}</span></span>
                <span className="small" style={{ display: 'block' }}>{r.planned_procedure}{r.site_of_lesion ? ` · ${r.site_of_lesion}` : ''}{r.diagnosis ? <span className="muted"> · {r.diagnosis}</span> : null}</span>
                <span className="row small" style={{ gap: 4, marginTop: 4 }}>
                  <span className={`badge ${r.checks_done === r.checks_total ? 'ok' : 'warn'}`}>{r.checks_done === r.checks_total ? 'Checklist complete' : `Checklist ${r.checks_done}/${r.checks_total}`}</span>
                  <span className="badge">{r.status === 'completed' ? `Done ${fmtDate(r.completed_on)}` : r.planned_date ? fmtDate(r.planned_date) : 'No date'}</span>
                  {r.status === 'postponed' && <span className="badge warn">{BOOKING_STATUS.postponed}</span>}
                  {r.is_admitted ? <span className="badge teal">IP {r.ip_number}{r.bed ? ` · ${r.bed}` : ''}</span> : <span className="badge">Local case</span>}
                </span>
              </span>
            </button>
            {r.status_reason && <div className="small muted">Reason: {r.status_reason}</div>}
            {open === r.id && <MinorDetail r={r} can={can} onStatus={setStatus} onChanged={live.reload} />}
          </div>
        ))}
      </div>
    </div>
  );
}

function MinorDetail({ r, can, onStatus, onChanged }: { r: Row; can: boolean; onStatus: (id: string, st: string, reason?: string, date?: string) => void; onChanged: () => void }) {
  const s = useSession();
  const [f, setF] = useState({ diagnosis: r.diagnosis ?? '', site_of_lesion: r.site_of_lesion ?? '', planned_procedure: r.planned_procedure, planned_date: r.planned_date ?? '' });
  const [edit, setEdit] = useState(false);
  const [mode, setMode] = useState<'' | 'postponed' | 'cancelled' | 'completed'>('');
  const [reason, setReason] = useState(''); const [date, setDate] = useState(todayIst());
  const [file, setFile] = useState<File | null>(null);
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  useEffect(() => setF({ diagnosis: r.diagnosis ?? '', site_of_lesion: r.site_of_lesion ?? '', planned_procedure: r.planned_procedure, planned_date: r.planned_date ?? '' }), [r]);
  const saveEdit = async () => {
    setErr('');
    const { error } = await supabase.from('surgery_waitlist').update({ diagnosis: f.diagnosis.trim() || null, site_of_lesion: f.site_of_lesion.trim() || null,
      planned_procedure: f.planned_procedure.trim(), planned_date: f.planned_date || null }).eq('id', r.id);
    if (error) setErr(friendlyError(error)); else { setEdit(false); onChanged(); }
  };
  const upload = async () => {
    if (!file) return; setBusy(true); setErr('');
    try { await uploadClinicalFile(s.unit!.id, r.patient_id, r.admission_id, file, `Pre-op photo · ${r.planned_procedure}`); setFile(null); onChanged(); }
    catch (e) { setErr(friendlyError(e)); }
    setBusy(false);
  };
  const open = r.status !== 'completed' && r.status !== 'cancelled';
  return (
    <div className="stack" style={{ gap: 10, borderTop: '1px solid var(--line)', paddingTop: 10 }}>
      {edit ? (
        <div className="stack" style={{ gap: 6 }}>
          <div className="grid g2">
            <div className="field"><label>Diagnosis</label><input value={f.diagnosis} onChange={(e) => setF({ ...f, diagnosis: e.target.value })} /></div>
            <div className="field"><label>Site of lesion</label><input value={f.site_of_lesion} onChange={(e) => setF({ ...f, site_of_lesion: e.target.value })} /></div>
            <div className="field"><label>Planned procedure</label><input value={f.planned_procedure} onChange={(e) => setF({ ...f, planned_procedure: e.target.value })} /></div>
            <div className="field"><label>Planned date</label><input type="date" value={f.planned_date} onChange={(e) => setF({ ...f, planned_date: e.target.value })} /></div>
          </div>
          <div className="row" style={{ gap: 6 }}><button disabled={!f.planned_procedure.trim()} onClick={saveEdit}>Save</button><button className="ghost" onClick={() => setEdit(false)}>Cancel</button></div>
        </div>
      ) : (
        <div className="row" style={{ gap: 6 }}>
          {can && open && <button className="ghost" onClick={() => setEdit(true)}>Edit details</button>}
          <Link className="btn ghost" href={`/booking/?id=${r.id}`}>Full booking</Link>
          <Link className="btn ghost" href={`/patient/?id=${r.patient_id}`}>Patient</Link>
        </div>
      )}
      <BookingChecklist bookingId={r.id} kind="minor" patientId={r.patient_id} admissionId={r.admission_id} onChange={onChanged} compact />
      {can && (
        <div className="stack" style={{ gap: 6 }}>
          <b className="small">Pre-operative photograph</b>
          <div className="row" style={{ flexWrap: 'nowrap', gap: 6 }}>
            <input type="file" accept="image/*" capture="environment" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
            <button disabled={!file || busy} onClick={upload}>{busy ? 'Uploading…' : 'Upload'}</button>
          </div>
        </div>
      )}
      {can && open && (
        mode ? (
          <div className="stack" style={{ gap: 6 }}>
            {mode === 'completed' ? <div className="field"><label>Procedure date</label><input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
              : <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder={`Reason for ${mode === 'postponed' ? 'postponing' : 'cancelling'}`} autoFocus />}
            <div className="row" style={{ gap: 6 }}>
              <button className={mode === 'completed' ? 'teal' : 'danger'} disabled={mode !== 'completed' && reason.trim().length < 2} onClick={() => onStatus(r.id, mode, reason, mode === 'completed' ? date : undefined)}>Confirm</button>
              <button className="ghost" onClick={() => setMode('')}>Back</button>
            </div>
          </div>
        ) : (
          <div className="row" style={{ gap: 6 }}>
            <button className="teal" onClick={() => setMode('completed')}>Mark completed</button>
            <button className="ghost" onClick={() => setMode('postponed')}>Postpone</button>
            <button className="ghost" style={{ color: 'var(--bad)' }} onClick={() => setMode('cancelled')}>Cancel</button>
          </div>
        )
      )}
      {err && <div className="msg err">{err}</div>}
    </div>
  );
}
