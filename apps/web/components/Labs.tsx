'use client';
import { useEffect, useMemo, useState } from 'react';
import { useSession } from '@/lib/session';
import { supabase, friendlyError } from '@/lib/supabase';
import { useLive, must } from '@/lib/data';
import { fmtDate, fmtDateTime } from '@/lib/format';
import { todayIst } from '@/lib/workflow';
import { readReport, parseReport, rowWarnings, flagOf, normUnit, REPORT_TYPES, type Analyte, type DraftRow, type LabReport, type LabValue } from '@/lib/labs';
import { uploadClinicalFile } from './BookingChecks';

export function useAnalytes() {
  const [a, setA] = useState<Analyte[]>([]);
  useEffect(() => { supabase.from('lab_analytes').select('*').order('sort_order').then(({ data }) => setA((data as Analyte[]) ?? [])); }, []);
  return a;
}

async function openDocument(id: string) {
  const { data } = await supabase.from('documents').select('storage_path').eq('id', id).single();
  if (!data) return;
  const u = await supabase.storage.from('clinical-files').createSignedUrl(data.storage_path, 600);
  if (u.data) window.open(u.data.signedUrl, '_blank');
}

/** Patient "Labs" tab: upload a report, check pending ones, and the serial table of verified values. */
export function LabsTab({ patientId, admissionId, sex }: { patientId: string; admissionId: string | null; sex: string }) {
  const s = useSession();
  const analytes = useAnalytes();
  const [mode, setMode] = useState<'' | 'upload' | { check: LabReport }>('');
  const q = useLive(async () => {
    const [vals, reps, surg] = await Promise.all([
      must(supabase.from('v_lab_values').select('*').eq('patient_id', patientId).order('report_date')),
      must(supabase.from('lab_reports').select('*').eq('patient_id', patientId).order('report_date', { ascending: false })),
      must(supabase.from('surgeries').select('surgery_date, procedure_done, admission:admissions!inner(patient_id)').eq('admission.patient_id', patientId).order('surgery_date')),
    ]);
    return { vals: vals as LabValue[], reps: reps as LabReport[], surgeries: (surg as unknown as { surgery_date: string; procedure_done: string }[]) };
  }, ['lab_reports'], [patientId]);

  if (mode === 'upload') return <ReportForm patientId={patientId} admissionId={admissionId} sex={sex} analytes={analytes} onDone={() => { setMode(''); q.reload(); }} onCancel={() => setMode('')} />;
  if (mode && typeof mode === 'object') return <ReportForm patientId={patientId} admissionId={admissionId} sex={sex} analytes={analytes} existing={mode.check} onDone={() => { setMode(''); q.reload(); }} onCancel={() => setMode('')} />;

  const pending = (q.data?.reps ?? []).filter((r) => r.status === 'pending');
  return (
    <div className="stack">
      {s.can('lab.upload') && <button className="teal" style={{ padding: 14 }} onClick={() => setMode('upload')}>+ Upload investigation report</button>}
      {pending.length > 0 && (
        <div className="card stack" style={{ gap: 6, borderColor: 'var(--warn)' }}>
          <h3 style={{ margin: 0 }}>Waiting to be checked · {pending.length}</h3>
          {pending.map((r) => (
            <div key={r.id} className="spread small" style={{ borderBottom: '1px solid #edf0f4', padding: '6px 0' }}>
              <span>{r.report_type} · {fmtDate(r.report_date)} · {r.draft.length} value{r.draft.length === 1 ? '' : 's'} read</span>
              {s.can('round.write') ? <button className="teal" style={{ padding: '5px 10px' }} onClick={() => setMode({ check: r })}>Check</button> : <span className="badge warn">Awaiting a doctor</span>}
            </div>
          ))}
        </div>
      )}
      <TrendTable vals={q.data?.vals ?? []} surgeries={q.data?.surgeries ?? []} />
      <div className="card stack" style={{ gap: 6 }}>
        <h3 style={{ margin: 0 }}>Reports · {(q.data?.reps ?? []).length}</h3>
        {(q.data?.reps ?? []).length === 0 && <p className="muted small" style={{ margin: 0 }}>No reports uploaded yet.</p>}
        {(q.data?.reps ?? []).map((r) => (
          <div key={r.id} className="spread small" style={{ borderBottom: '1px solid #edf0f4', padding: '6px 0' }}>
            <span>{fmtDate(r.report_date)} · {r.report_type} <span className="muted">· {r.method === 'ocr' ? 'photo' : r.method === 'pdf_text' ? 'PDF' : 'typed in'}</span>
              {r.status === 'rejected' && <span className="muted"> · rejected: {r.status_reason}</span>}</span>
            <span className="row" style={{ gap: 4 }}>
              <span className={`badge ${r.status === 'verified' ? 'ok' : r.status === 'pending' ? 'warn' : ''}`}>{r.status === 'verified' ? 'Checked' : r.status === 'pending' ? 'To check' : 'Rejected'}</span>
              {r.document_id && <button className="ghost" style={{ padding: '3px 9px' }} onClick={() => openDocument(r.document_id!)}>Original</button>}
            </span>
          </div>
        ))}
      </div>
      {q.error && <div className="msg err">{q.error}</div>}
    </div>
  );
}

// ---------------------------------------------------------------- serial table
const Spark = ({ pts, lo, hi }: { pts: number[]; lo: number | null; hi: number | null }) => {
  if (pts.length < 2) return null;
  const all = [...pts, ...(lo != null ? [lo] : []), ...(hi != null ? [hi] : [])];
  const mn = Math.min(...all), mx = Math.max(...all), W = 70, H = 22, k = (v: number) => H - 2 - ((v - mn) / (mx - mn || 1)) * (H - 4);
  const x = (i: number) => 2 + (i * (W - 4)) / (pts.length - 1);
  return (
    <svg width={W} height={H} aria-hidden="true" style={{ display: 'block' }}>
      {lo != null && hi != null && <rect x={0} y={k(hi)} width={W} height={Math.max(1, k(lo) - k(hi))} fill="#e3f3ea" />}
      <polyline fill="none" stroke="var(--navy)" strokeWidth="1.5" points={pts.map((v, i) => `${x(i)},${k(v)}`).join(' ')} />
      {pts.map((v, i) => <circle key={i} cx={x(i)} cy={k(v)} r="2" fill={(lo != null && v < lo) || (hi != null && v > hi) ? 'var(--bad)' : 'var(--navy)'} />)}
    </svg>
  );
};

/** Parameters down, dates across (oldest → newest). High in red, low in blue, ↑↓ against the previous value.
 *  A change is not interpreted when the units differ; tap a value to open its source report. */
function TrendTable({ vals, surgeries }: { vals: LabValue[]; surgeries: { surgery_date: string; procedure_done: string }[] }) {
  const [grp, setGrp] = useState('');
  const dates = useMemo(() => [...new Set(vals.map((v) => v.report_date))].sort(), [vals]);
  const shown = dates.slice(-8);
  const groups = [...new Set(vals.map((v) => v.grp))];
  const rows = useMemo(() => {
    const m = new Map<string, LabValue[]>();
    vals.filter((v) => !grp || v.grp === grp).forEach((v) => { const k = v.analyte_code ?? `x:${v.name}`; m.set(k, [...(m.get(k) ?? []), v]); });
    return [...m.values()].sort((a, b) => a[0].sort_order - b[0].sort_order || a[0].name.localeCompare(b[0].name));
  }, [vals, grp]);
  const op = surgeries.map((s) => s.surgery_date);
  if (!vals.length) return <div className="card"><h3 style={{ margin: 0 }}>Serial investigations</h3><p className="muted small" style={{ margin: '6px 0 0' }}>No checked values yet. Upload a report and check it to start the table.</p></div>;
  return (
    <div className="card stack" style={{ gap: 8 }}>
      <div className="spread"><h3 style={{ margin: 0 }}>Serial investigations</h3><span className="small muted">{dates.length} date{dates.length === 1 ? '' : 's'}{dates.length > 8 ? ' · latest 8 shown' : ''}</span></div>
      {groups.length > 1 && <div className="tabs"><button className={!grp ? 'on' : ''} onClick={() => setGrp('')}>All</button>{groups.map((g) => <button key={g} className={grp === g ? 'on' : ''} onClick={() => setGrp(g)}>{g}</button>)}</div>}
      <div className="table-wrap">
        <table className="t" style={{ fontSize: 13 }}>
          <thead><tr><th style={{ position: 'sticky', left: 0, background: '#fafbfc', zIndex: 1 }}>Test</th>
            {shown.map((d) => <th key={d} style={{ whiteSpace: 'nowrap', borderLeft: op.some((o) => o > (shown[shown.indexOf(d) - 1] ?? '') && o <= d) ? '3px solid var(--teal)' : undefined }}>{fmtDate(d).slice(0, 6)}</th>)}
            <th>Range</th><th>Trend</th></tr></thead>
          <tbody>{rows.map((r) => {
            const first = r[0]; const units = new Set(r.map((v) => normUnit(v.unit ?? '')).filter(Boolean));
            const mixed = units.size > 1;
            const nums = r.filter((v) => v.value_num != null && shown.includes(v.report_date)).map((v) => Number(v.value_num));
            const last = r[r.length - 1];
            return (
              <tr key={first.analyte_code ?? first.name}>
                <td style={{ position: 'sticky', left: 0, background: '#fff', zIndex: 1, fontWeight: 600 }}>{first.name}<div className="muted" style={{ fontWeight: 400, fontSize: 11.5 }}>{[...units].join(' / ') || '—'}{mixed && <span style={{ color: 'var(--bad)' }}> · units differ, check</span>}</div></td>
                {shown.map((d) => {
                  const here = r.filter((v) => v.report_date === d); const v = here[here.length - 1];
                  if (!v) return <td key={d} className="muted">·</td>;
                  const idx = r.indexOf(v); const prev = r[idx - 1];
                  const sameUnit = prev && normUnit(prev.unit ?? '') === normUnit(v.unit ?? '');
                  const arrow = prev && sameUnit && v.value_num != null && prev.value_num != null ? (Number(v.value_num) > Number(prev.value_num) ? '↑' : Number(v.value_num) < Number(prev.value_num) ? '↓' : '') : '';
                  return (
                    <td key={d} style={{ whiteSpace: 'nowrap' }}>
                      <button type="button" className="ghost" disabled={!v.source_document_id} onClick={() => v.source_document_id && openDocument(v.source_document_id)}
                        title={`${v.name} ${v.value_num ?? v.value_text} ${v.unit ?? ''} · checked by ${v.verified_by_name ?? '—'}`}
                        style={{ border: 0, padding: 0, background: 'transparent', fontWeight: v.flag && v.flag !== 'N' ? 700 : 500, color: v.flag === 'H' ? 'var(--bad)' : v.flag === 'L' ? '#1f5fbf' : 'var(--ink)' }}>
                        {v.value_num ?? v.value_text}{v.flag === 'H' ? ' H' : v.flag === 'L' ? ' L' : ''}{arrow && <span className="muted" style={{ fontWeight: 400 }}> {arrow}</span>}
                      </button>
                    </td>
                  );
                })}
                <td className="muted" style={{ whiteSpace: 'nowrap', fontSize: 12 }}>{last.ref_low ?? ''}{last.ref_low != null || last.ref_high != null ? '–' : ''}{last.ref_high ?? ''}{last.ref_source === 'default' ? '*' : ''}</td>
                <td>{!mixed && <Spark pts={nums} lo={last.ref_low != null ? Number(last.ref_low) : null} hi={last.ref_high != null ? Number(last.ref_high) : null} />}</td>
              </tr>
            );
          })}</tbody>
        </table>
      </div>
      <p className="small muted" style={{ margin: 0 }}>Red H = above range, blue L = below. * = usual adult range (the report printed none). {op.length ? 'Teal line = surgery (pre-op left, post-op right). ' : ''}Arrows are shown only when units match. Tap a value to open its original report.</p>
    </div>
  );
}

// ---------------------------------------------------------------- upload, read on the phone, check
function ReportForm({ patientId, admissionId, sex, analytes, existing, onDone, onCancel }: {
  patientId: string; admissionId: string | null; sex: string; analytes: Analyte[]; existing?: LabReport; onDone: () => void; onCancel: () => void;
}) {
  const s = useSession();
  const canCheck = s.can('round.write');
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [date, setDate] = useState(existing?.report_date ?? todayIst());
  const [type, setType] = useState(existing?.report_type ?? 'Blood');
  const [rows, setRows] = useState<DraftRow[]>(existing?.draft ?? []);
  const [raw, setRaw] = useState(existing?.raw_text ?? '');
  const [method, setMethod] = useState<'pdf_text' | 'ocr' | 'manual'>((existing?.method as 'pdf_text') ?? 'manual');
  const [progress, setProgress] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [showRaw, setShowRaw] = useState(false);
  const [pendingInv, setPendingInv] = useState<{ id: string; name: string }[]>([]);
  const [inv, setInv] = useState<Record<string, boolean>>({});
  const [confirmed, setConfirmed] = useState(false);

  useEffect(() => {
    if (!admissionId) return;
    supabase.from('investigations').select('id, name').eq('admission_id', admissionId).eq('status', 'pending').then(({ data }) => setPendingInv((data as { id: string; name: string }[]) ?? []));
  }, [admissionId]);
  useEffect(() => {
    if (existing?.document_id) supabase.from('documents').select('storage_path, kind').eq('id', existing.document_id).single().then(async ({ data }) => {
      if (data && (data as { kind: string }).kind === 'photo') setPreview((await supabase.storage.from('clinical-files').createSignedUrl((data as { storage_path: string }).storage_path, 3600)).data?.signedUrl ?? null);
    });
  }, [existing?.document_id]);

  const pick = (f: File | null) => {
    setFile(f); setRows([]); setRaw(''); setErr(''); setConfirmed(false);
    setPreview(f && f.type.startsWith('image/') ? URL.createObjectURL(f) : null);
  };
  const read = async () => {
    if (!file) return;
    setBusy(true); setErr('');
    try {
      const r = await readReport(file, setProgress);
      setRaw(r.text); setMethod(r.method);
      const found = parseReport(r.text, analytes);
      setRows(found.length ? found : [blank()]);
      setProgress(found.length ? `Found ${found.length} value${found.length === 1 ? '' : 's'}. Check every row against the report.` : 'No known test names were found. Type the values below.');
    } catch (e) { setErr(`Could not read the file on this phone: ${friendlyError(e)}. You can still type the values.`); setRows([blank()]); }
    setBusy(false);
  };
  const blank = (): DraftRow => ({ analyte_code: '', name: '', value: '', unit: '', ref_low: '', ref_high: '' });
  const setRow = (i: number, p: Partial<DraftRow>) => setRows((r) => r.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const clean = rows.filter((r) => (r.analyte_code || r.name.trim()) && r.value.trim());

  /** Save the original and the draft (status: to check). Returns the report id. */
  const saveDraft = async (): Promise<string> => {
    if (existing) {
      const { error } = await supabase.from('lab_reports').update({ draft: rows, report_date: date, report_type: type }).eq('id', existing.id);
      if (error) throw error; return existing.id;
    }
    const doc = file ? await uploadClinicalFile(s.unit!.id, patientId, admissionId, file, `${type} report ${date}`) : null;
    const { data, error } = await supabase.from('lab_reports').insert({ patient_id: patientId, admission_id: admissionId, unit_id: s.unit!.id, document_id: doc,
      report_date: date, report_type: type, method: file ? method : 'manual', raw_text: raw || null, draft: rows }).select('id').single();
    if (error) throw error; return data.id as string;
  };
  const submit = async (verify: boolean) => {
    setErr('');
    if (verify && !clean.length) { setErr('Enter at least one value.'); return; }
    if (verify && !confirmed) { setErr('Tick the box to confirm you checked every value against the original report.'); return; }
    setBusy(true);
    try {
      const id = await saveDraft();
      if (verify) {
        const { error } = await supabase.rpc('verify_lab_report', { p_report: id, p_values: clean.map((r) => ({ ...r, name: r.name || analytes.find((a) => a.code === r.analyte_code)?.name })),
          p_report_date: date, p_investigations: Object.keys(inv).filter((k) => inv[k]) });
        if (error) throw error;
      }
      onDone();
    } catch (e) { setErr(friendlyError(e)); }
    setBusy(false);
  };
  const reject = async () => {
    const why = prompt('Why is this report being rejected? (e.g. wrong patient, unreadable photo)');
    if (!why || !existing) return;
    const { error } = await supabase.rpc('reject_lab_report', { p_report: existing.id, p_reason: why });
    if (error) setErr(friendlyError(error)); else onDone();
  };

  return (
    <div className="card stack" style={{ gap: 10 }}>
      <div className="spread"><h3 style={{ margin: 0 }}>{existing ? 'Check report' : 'Upload investigation report'}</h3><button className="ghost" style={{ padding: '4px 10px' }} onClick={onCancel}>Close</button></div>
      {!existing && (
        <>
          <div className="grid g2">
            <label className="btn teal" style={{ padding: 14, margin: 0, color: '#fff' }}>📷 Take photo<input type="file" accept="image/*" capture="environment" hidden onChange={(e) => pick(e.target.files?.[0] ?? null)} /></label>
            <label className="btn ghost" style={{ padding: 14, margin: 0 }}>Choose PDF / image<input type="file" accept="application/pdf,image/*" hidden onChange={(e) => pick(e.target.files?.[0] ?? null)} /></label>
          </div>
          {file && <div className="small">{file.name} · {(file.size / 1024).toFixed(0)} KB</div>}
        </>
      )}
      <div className="grid g2">
        <div className="field"><label>Report date</label><input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
        <div className="field"><label>Type</label><select value={type} onChange={(e) => setType(e.target.value)}>{REPORT_TYPES.map((t) => <option key={t}>{t}</option>)}</select></div>
      </div>
      {!existing && file && !rows.length && <button disabled={busy} onClick={read} style={{ padding: 12 }}>{busy ? 'Reading…' : 'Read values from the report'}</button>}
      {!existing && !file && !rows.length && <button className="ghost" onClick={() => setRows([blank()])}>Type values without a file</button>}
      {progress && <div className="msg info small">{progress}</div>}
      <p className="small muted" style={{ margin: 0 }}>The report is read on this phone. Nothing is sent to any outside service. The original is stored unchanged.</p>

      {preview && <details open><summary className="small" style={{ fontWeight: 600 }}>Original report</summary><img src={preview} alt="Original report" style={{ width: '100%', borderRadius: 6, border: '1px solid var(--line)', marginTop: 6 }} /></details>}
      {!preview && existing?.document_id && <button className="ghost" onClick={() => openDocument(existing.document_id!)}>Open original report</button>}

      {rows.length > 0 && (
        <div className="stack" style={{ gap: 8 }}>
          <b className="small">Values — check each one against the original</b>
          {rows.map((r, i) => {
            const a = analytes.find((x) => x.code === r.analyte_code);
            const w = rowWarnings(r, a);
            const lo = r.ref_low || (a ? (sex === 'F' && a.ref_low_f != null ? a.ref_low_f : a.ref_low) : '');
            const hi = r.ref_high || (a ? (sex === 'F' && a.ref_high_f != null ? a.ref_high_f : a.ref_high) : '');
            const f = flagOf(r.value, lo, hi);
            return (
              <div key={i} style={{ border: `1px solid ${w.length ? 'var(--warn)' : 'var(--line)'}`, borderRadius: 6, padding: 8 }}>
                <div className="row" style={{ flexWrap: 'nowrap', gap: 6 }}>
                  <select value={r.analyte_code} onChange={(e) => { const x = analytes.find((y) => y.code === e.target.value); setRow(i, { analyte_code: e.target.value, name: x?.name ?? r.name }); }} style={{ flex: 2 }}>
                    <option value="">Other test…</option>{analytes.map((x) => <option key={x.code} value={x.code}>{x.name}</option>)}</select>
                  <input value={r.value} onChange={(e) => setRow(i, { value: e.target.value })} placeholder="Value" inputMode="decimal" style={{ flex: 1, fontWeight: 700, color: f === 'H' ? 'var(--bad)' : f === 'L' ? '#1f5fbf' : undefined }} />
                  <button className="ghost" style={{ padding: '4px 9px' }} onClick={() => setRows(rows.filter((_, j) => j !== i))} aria-label="Remove row">✕</button>
                </div>
                {!r.analyte_code && <input style={{ marginTop: 6 }} value={r.name} onChange={(e) => setRow(i, { name: e.target.value })} placeholder="Test name, e.g. Peripheral smear" />}
                <div style={{ marginTop: 6, display: 'grid', gridTemplateColumns: '1.4fr 1fr 1fr', gap: 6 }}>
                  <input value={r.unit} onChange={(e) => setRow(i, { unit: e.target.value })} placeholder={a?.unit ? `Unit (${a.unit})` : 'Unit'} />
                  <input value={r.ref_low} onChange={(e) => setRow(i, { ref_low: e.target.value })} placeholder={`Low${a?.ref_low != null ? ` (${lo})` : ''}`} inputMode="decimal" />
                  <input value={r.ref_high} onChange={(e) => setRow(i, { ref_high: e.target.value })} placeholder={`High${a?.ref_high != null ? ` (${hi})` : ''}`} inputMode="decimal" />
                </div>
                {f && f !== 'N' && <div className="small" style={{ color: f === 'H' ? 'var(--bad)' : '#1f5fbf', marginTop: 4 }}>{f === 'H' ? 'Above' : 'Below'} range{!r.ref_low && !r.ref_high ? ' (usual adult range)' : ''}</div>}
                {w.map((x) => <div key={x} className="small" style={{ color: 'var(--warn)', marginTop: 4 }}>⚠ {x}</div>)}
                {r.line && <div className="small muted" style={{ marginTop: 4 }}>Read from: “{r.line}”</div>}
              </div>
            );
          })}
          <button className="ghost" onClick={() => setRows([...rows, blank()])}>+ Add a value</button>
          {raw && <><button className="ghost" style={{ alignSelf: 'flex-start', padding: '4px 10px' }} onClick={() => setShowRaw(!showRaw)}>{showRaw ? 'Hide' : 'Show'} all text read</button>
            {showRaw && <pre style={{ whiteSpace: 'pre-wrap', fontSize: 12, background: '#fafbfc', border: '1px solid var(--line)', borderRadius: 6, padding: 8, maxHeight: 260, overflow: 'auto' }}>{raw}</pre>}</>}

          {canCheck && pendingInv.length > 0 && (
            <div className="stack" style={{ gap: 4 }}>
              <b className="small">This report answers these pending investigations:</b>
              {pendingInv.map((p) => <label key={p.id} style={{ display: 'flex', gap: 8, alignItems: 'center', color: 'var(--ink)', margin: 0 }}><input type="checkbox" style={{ width: 20, height: 20 }} checked={!!inv[p.id]} onChange={(e) => setInv({ ...inv, [p.id]: e.target.checked })} />{p.name}</label>)}
            </div>
          )}
          {canCheck && <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', color: 'var(--ink)', margin: 0, fontWeight: 600 }}>
            <input type="checkbox" style={{ width: 22, height: 22, flex: 'none' }} checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
            I have checked every value, unit and date against the original report.</label>}
        </div>
      )}
      {err && <div className="msg err">{err}</div>}
      {rows.length > 0 && (
        <div className="row" style={{ gap: 6 }}>
          {canCheck && <button className="teal" disabled={busy || !clean.length} onClick={() => submit(true)}>{busy ? 'Saving…' : 'Save checked values'}</button>}
          <button className={canCheck ? 'ghost' : 'teal'} disabled={busy} onClick={() => submit(false)}>{existing ? 'Save draft' : 'Save for checking later'}</button>
          {existing && <button className="ghost" style={{ color: 'var(--bad)' }} onClick={reject}>Reject</button>}
        </div>
      )}
      <p className="small muted" style={{ margin: 0 }}>Values join the patient’s serial table only after a doctor checks them. Checked by {s.staff?.full_name} · {fmtDateTime(new Date().toISOString())}.</p>
    </div>
  );
}
