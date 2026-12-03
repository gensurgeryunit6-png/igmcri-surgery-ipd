'use client';
import { useEffect, useMemo, useState } from 'react';
import { useSession } from '@/lib/session';
import { supabase, friendlyError } from '@/lib/supabase';
import { useLive, must } from '@/lib/data';
import { fmtDateTime } from '@/lib/format';

// ---------------------------------------------------------------- template model (stored in assessment_templates)
type Item = { k: string; label: string; t: string; unit?: string; n?: number; opts?: string[]; ph?: string; req?: boolean };
type Section = { title: string; items: Item[] };
export type Template = { code: string; name: string; keywords: string[]; definition: { sections: Section[] }; sort_order: number };
type Val = string | boolean | string[] | Record<string, string> | Record<string, { label: string; value: string }[]> | undefined;
type Data = Record<string, Val> & { _extra?: Record<string, string>; _custom?: Record<string, { label: string; value: string }[]> };
type Current = { id: string; root_id: string; template_code: string; template_name: string; data: Data; note: string; created_at: string;
  author_name: string | null; versions: number; edit_reason: string | null };

const CHOICES: Record<string, string[]> = {
  yn: ['Yes', 'No', 'Not asked'],
  pn: ['Present', 'Absent', 'Not examined'],
  nae: ['Normal', 'Abnormal', 'Not examined'],
  side: ['Right', 'Left', 'Bilateral'],
};
const PULSE = ['Present', 'Feeble', 'Absent'];
const VITALS = [{ k: 'pulse', l: 'Pulse /min' }, { k: 'bp', l: 'BP mmHg' }, { k: 'temp', l: 'Temp °F' }, { k: 'rr', l: 'RR /min' }, { k: 'spo2', l: 'SpO₂ %' }];
const key = (sec: Section, it: Item) => `${sec.title}.${it.k}`;

/** Pick the template whose keywords match the diagnosis; else the custom template. */
export function templateFor(templates: Template[], diagnosis?: string | null) {
  const d = (diagnosis ?? '').toLowerCase();
  return templates.find((t) => t.keywords.some((k) => d.includes(k))) ?? templates.find((t) => t.code === 'custom') ?? templates[0];
}

/** Formatted clinical note from what was entered. Blank items are left out; nothing is assumed normal. */
export function buildNote(t: Template, data: Data, diagnosis?: string) {
  const lines: string[] = [`${t.name.toUpperCase()} — HISTORY AND EXAMINATION`];
  for (const sec of t.definition.sections) {
    const out: string[] = [];
    for (const it of sec.items) {
      const v = data[key(sec, it)];
      let txt = '';
      if (it.t === 'check') { if (v) txt = 'Done / ordered'; }
      else if (it.t === 'dims') { const a = (v as string[] | undefined) ?? []; if (a.some(Boolean)) txt = a.map((x) => x || '?').join(' × ') + ` ${it.unit ?? ''}`; }
      else if (it.t === 'vitals') { const o = (v as Record<string, string> | undefined) ?? {}; txt = VITALS.filter((x) => o[x.k]).map((x) => `${x.l.split(' ')[0]} ${o[x.k]}`).join(', '); }
      else if (it.t === 'pulse') { const o = (v as Record<string, string> | undefined) ?? {}; txt = [o.R && `R ${o.R}`, o.L && `L ${o.L}`].filter(Boolean).join(', '); }
      else if (it.t === 'nae') { const o = (v as Record<string, string> | undefined) ?? {}; txt = o.s ? `${o.s}${o.note ? ` — ${o.note}` : ''}` : ''; }
      else if (it.t === 'num') { if (v) txt = `${v}${it.unit ? ` ${it.unit}` : ''}`; }
      else if (typeof v === 'string') txt = v.trim();
      if (txt) out.push(`${it.label}: ${txt}`);
    }
    for (const c of data._custom?.[sec.title] ?? []) if (c.label.trim() && c.value.trim()) out.push(`${c.label.trim()}: ${c.value.trim()}`);
    const extra = data._extra?.[sec.title]?.trim();
    if (extra) out.push(`Additional findings: ${extra}`);
    if (out.length) lines.push('', sec.title.toUpperCase(), ...out.map((x) => `• ${x}`));
  }
  if (diagnosis && !lines.some((l) => l.startsWith('• Diagnosis:'))) lines.push('', `Diagnosis: ${diagnosis}`);
  return lines.join('\n');
}

export function useTemplates() {
  const [t, setT] = useState<Template[]>([]);
  useEffect(() => { supabase.from('assessment_templates').select('*').eq('active', true).order('sort_order').then(({ data }) => setT((data as Template[]) ?? [])); }, []);
  return t;
}

/** History & examination for one admission: saved assessments (with versions) and the template form. */
export function Assessments({ admissionId, diagnosis: dxProp, active }: { admissionId: string; diagnosis?: string | null; active: boolean }) {
  const s = useSession();
  const [dxLoaded, setDx] = useState<string | null>(null);
  useEffect(() => {
    if (dxProp !== undefined) return;
    supabase.from('diagnoses').select('description, kind, created_at').eq('admission_id', admissionId).order('created_at', { ascending: false })
      .then(({ data }) => { const r = (data as { description: string; kind: string }[]) ?? []; setDx((r.find((x) => x.kind === 'final') ?? r[0])?.description ?? null); });
  }, [admissionId, dxProp]);
  const diagnosis = dxProp ?? dxLoaded;
  const templates = useTemplates();
  const q = useLive(async () => (await must(supabase.from('v_assessments_current').select('*').eq('admission_id', admissionId).order('created_at', { ascending: false }))) as Current[],
    ['clinical_assessments'], [admissionId]);
  const [form, setForm] = useState<{ code: string; edit?: Current } | null>(null);
  const [versions, setVersions] = useState<{ root: string; rows: Current[] } | null>(null);
  const [sent, setSent] = useState('');

  const openNew = () => { const t = templateFor(templates, diagnosis); if (t) setForm({ code: t.code }); };
  const showVersions = async (root: string) => {
    const { data } = await supabase.from('clinical_assessments').select('*, author:staff!clinical_assessments_created_by_fkey(full_name)').eq('root_id', root).order('created_at', { ascending: false });
    setVersions({ root, rows: ((data ?? []) as (Current & { author: { full_name: string } | null })[]).map((r) => ({ ...r, author_name: r.author?.full_name ?? null })) });
  };

  if (form) {
    const t = templates.find((x) => x.code === form.code);
    if (!t) return <p className="muted">Loading templates…</p>;
    return <AssessmentForm key={t.code + (form.edit?.id ?? '')} templates={templates} template={t} admissionId={admissionId} diagnosis={diagnosis} edit={form.edit}
      onTemplate={(code) => setForm({ code })} onCancel={() => setForm(null)}
      onSaved={(msg) => { setForm(null); setSent(msg); q.reload(); }} />;
  }

  return (
    <div className="card stack">
      <div className="spread">
        <h3 style={{ margin: 0 }}>History & examination</h3>
        {active && s.can('round.write') && <button className="teal" onClick={openNew} disabled={!templates.length}>+ New assessment</button>}
      </div>
      {sent && <div className="msg ok small">{sent}</div>}
      {!q.data?.length && <p className="muted small" style={{ margin: 0 }}>No assessment yet. The template opens automatically for the diagnosis{diagnosis ? ` (${diagnosis})` : ''}.</p>}
      {(q.data ?? []).map((a) => (
        <div key={a.root_id} style={{ border: '1px solid var(--line)', borderRadius: 6, padding: 10 }}>
          <div className="spread">
            <span><b>{a.template_name}</b> <span className="small muted">· {fmtDateTime(a.created_at)} · {a.author_name}{a.versions > 1 ? ` · updated (${a.versions} versions)` : ''}</span></span>
            <span className="row" style={{ gap: 4 }}>
              {a.versions > 1 && <button className="ghost" style={{ padding: '4px 10px' }} onClick={() => versions?.root === a.root_id ? setVersions(null) : showVersions(a.root_id)}>Versions</button>}
              {active && s.can('round.write') && <button className="ghost" style={{ padding: '4px 10px' }} onClick={() => setForm({ code: a.template_code, edit: a })}>Update</button>}
            </span>
          </div>
          <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: 13.5, margin: '8px 0 0' }}>{a.note}</pre>
          {versions?.root === a.root_id && (
            <div className="stack" style={{ gap: 6, marginTop: 8, borderTop: '1px dashed var(--line)', paddingTop: 8 }}>
              {versions.rows.map((v, i) => (
                <details key={v.id}>
                  <summary className="small">{i === 0 ? 'Current' : `Earlier version ${versions.rows.length - i}`} · {fmtDateTime(v.created_at)} · {v.author_name}{v.edit_reason ? ` · “${v.edit_reason}”` : ''}</summary>
                  <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: 13, margin: '6px 0 0' }}>{v.note}</pre>
                </details>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function AssessmentForm({ templates, template: t, admissionId, diagnosis, edit, onTemplate, onCancel, onSaved }: {
  templates: Template[]; template: Template; admissionId: string; diagnosis?: string | null; edit?: Current;
  onTemplate: (code: string) => void; onCancel: () => void; onSaved: (msg: string) => void;
}) {
  const [data, setData] = useState<Data>(() => edit?.data ?? { 'Provisional diagnosis.diagnosis': diagnosis ?? '' });
  const [openSec, setOpenSec] = useState<string>(t.definition.sections[0]?.title ?? '');
  const [preview, setPreview] = useState(false);
  const [reason, setReason] = useState('');
  const [sendOrders, setSendOrders] = useState(true);
  const [usePlanned, setUsePlanned] = useState(true);
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const set = (k: string, v: Val) => setData((d) => ({ ...d, [k]: v }));
  const dx = (data['Provisional diagnosis.diagnosis'] as string) || diagnosis || '';
  const note = useMemo(() => buildNote(t, data), [t, data]);
  const invx = t.definition.sections.find((x) => x.title === 'Investigations')?.items.filter((i) => i.t === 'check' && data[`Investigations.${i.k}`]) ?? [];
  const opinions = ((data['Treatment plan.opinions'] as string) ?? '').trim();
  const planned = ((data['Treatment plan.planned_procedure'] as string) ?? '').trim();
  const filled = (sec: Section) => sec.items.filter((i) => { const v = data[key(sec, i)]; return v !== undefined && v !== '' && !(typeof v === 'object' && !Array.isArray(v) && !Object.values(v).some(Boolean)) && !(Array.isArray(v) && !v.some(Boolean)); }).length;

  const save = async () => {
    setErr('');
    if (edit && reason.trim().length < 2) { setErr('Give a reason for the update.'); return; }
    setBusy(true);
    const { error } = await supabase.from('clinical_assessments').insert({ admission_id: admissionId, template_code: t.code, data, note,
      root_id: edit?.root_id ?? null, edit_reason: edit ? reason.trim() : null });
    if (error) { setErr(friendlyError(error)); setBusy(false); return; }
    let msg = 'Assessment saved.';
    if (sendOrders && !edit) {
      const labels: Record<string, string> = { cbc: 'CBC', rft: 'RFT', lft: 'LFT', blood_sugar: 'RBS', hba1c: 'HbA1c', electrolytes: 'Serum electrolytes', coag: 'Coagulation profile (PT/INR)', urine: 'Urine routine' };
      for (const i of invx) await supabase.rpc('place_order', { p_admission: admissionId, p: { category: 'investigation', subtype: i.k === 'urine' ? 'other' : 'blood', item: labels[i.k] ?? i.label } });
      if (opinions) await supabase.rpc('place_order', { p_admission: admissionId, p: { category: 'other', subtype: 'opinion', item: 'Specialist opinion', details: { value: opinions } } });
      if (invx.length || opinions) msg += ` ${invx.length + (opinions ? 1 : 0)} order(s) sent.`;
    }
    if (usePlanned && planned) await supabase.from('admissions').update({ planned_procedure: planned }).eq('id', admissionId);
    setBusy(false); onSaved(msg);
  };

  if (preview) return (
    <div className="card stack">
      <h3 style={{ margin: 0 }}>Preview</h3>
      <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: 14, margin: 0, background: '#fafbfc', border: '1px solid var(--line)', borderRadius: 6, padding: 10 }}>{note}</pre>
      {edit && <div className="field"><label className="req">Reason for the update</label><input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Examined after reduction" /></div>}
      {!edit && (invx.length > 0 || opinions) && <label style={{ display: 'flex', gap: 8, color: 'var(--ink)' }}><input type="checkbox" style={{ width: 20, height: 20 }} checked={sendOrders} onChange={(e) => setSendOrders(e.target.checked)} />
        Also order {invx.map((i) => i.label.replace(' (where relevant)', '')).join(', ')}{opinions ? `${invx.length ? ' and ' : ''}specialist opinion (${opinions})` : ''}</label>}
      {planned && <label style={{ display: 'flex', gap: 8, color: 'var(--ink)' }}><input type="checkbox" style={{ width: 20, height: 20 }} checked={usePlanned} onChange={(e) => setUsePlanned(e.target.checked)} />Set “{planned}” as the planned procedure</label>}
      {err && <div className="msg err">{err}</div>}
      <div className="row"><button className="teal" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save'}</button><button className="ghost" onClick={() => setPreview(false)}>Back to edit</button></div>
      <p className="small muted" style={{ margin: 0 }}>Saved with today’s date, time and your name. Earlier versions are kept.</p>
    </div>
  );

  return (
    <div className="card stack" style={{ gap: 10 }}>
      <div className="spread">
        <h3 style={{ margin: 0 }}>{edit ? 'Update assessment' : 'New assessment'}</h3>
        <button className="ghost" style={{ padding: '4px 10px' }} onClick={onCancel}>Cancel</button>
      </div>
      <div className="field"><label>Template</label>
        <select value={t.code} disabled={!!edit} onChange={(e) => onTemplate(e.target.value)}>{templates.map((x) => <option key={x.code} value={x.code}>{x.name}</option>)}</select></div>
      {t.definition.sections.map((sec) => {
        const isOpen = openSec === sec.title;
        return (
          <div key={sec.title} style={{ border: '1px solid var(--line)', borderRadius: 8 }}>
            <button type="button" className="ghost" onClick={() => setOpenSec(isOpen ? '' : sec.title)}
              style={{ width: '100%', border: 0, display: 'flex', justifyContent: 'space-between', padding: '12px 12px', borderRadius: 8 }}>
              <span>{sec.title}</span><span className="small muted">{filled(sec)}/{sec.items.length} {isOpen ? '▲' : '▼'}</span>
            </button>
            {isOpen && (
              <div className="stack" style={{ gap: 10, padding: '0 12px 12px' }}>
                {sec.items.map((it) => <Field key={it.k} it={it} v={data[key(sec, it)]} onChange={(v) => set(key(sec, it), v)} />)}
                {(data._custom?.[sec.title] ?? []).map((c, i) => (
                  <div key={i} className="grid g2">
                    <input value={c.label} onChange={(e) => setData((d) => { const cu = { ...(d._custom ?? {}) }; const arr = [...(cu[sec.title] ?? [])]; arr[i] = { ...arr[i], label: e.target.value }; cu[sec.title] = arr; return { ...d, _custom: cu }; })} placeholder="Finding" />
                    <input value={c.value} onChange={(e) => setData((d) => { const cu = { ...(d._custom ?? {}) }; const arr = [...(cu[sec.title] ?? [])]; arr[i] = { ...arr[i], value: e.target.value }; cu[sec.title] = arr; return { ...d, _custom: cu }; })} placeholder="Value" />
                  </div>
                ))}
                <button type="button" className="ghost" style={{ padding: '6px 10px', alignSelf: 'flex-start' }}
                  onClick={() => setData((d) => ({ ...d, _custom: { ...(d._custom ?? {}), [sec.title]: [...(d._custom?.[sec.title] ?? []), { label: '', value: '' }] } }))}>+ Add finding</button>
                <textarea value={data._extra?.[sec.title] ?? ''} placeholder="Additional findings (free text)" style={{ minHeight: 50 }}
                  onChange={(e) => setData((d) => ({ ...d, _extra: { ...(d._extra ?? {}), [sec.title]: e.target.value } }))} />
              </div>
            )}
          </div>
        );
      })}
      {err && <div className="msg err">{err}</div>}
      <button className="teal" style={{ padding: 12 }} onClick={() => setPreview(true)}>Preview note</button>
      <p className="small muted" style={{ margin: 0 }}>Nothing is filled in as normal by default. Blank items are left out of the note.{dx ? '' : ' Enter the diagnosis under Provisional diagnosis.'}</p>
    </div>
  );
}

function Seg({ opts, v, onChange }: { opts: string[]; v?: string; onChange: (v: string | undefined) => void }) {
  return (
    <div className="row" style={{ gap: 4 }}>
      {opts.map((o) => (
        <button key={o} type="button" onClick={() => onChange(v === o ? undefined : o)}
          className={v === o ? 'teal' : 'ghost'}
          style={{ padding: '7px 11px', fontWeight: v === o ? 700 : 500, fontSize: 13.5 }}>{o}</button>
      ))}
    </div>
  );
}

function Field({ it, v, onChange }: { it: Item; v: Val; onChange: (v: Val) => void }) {
  const lab = <label style={{ color: 'var(--ink)', fontWeight: 600, fontSize: 13.5 }}>{it.label}{it.unit && it.t === 'num' ? ` (${it.unit})` : ''}</label>;
  switch (it.t) {
    case 'yn': case 'pn': case 'side':
      return <div>{lab}<Seg opts={CHOICES[it.t]} v={v as string} onChange={onChange} /></div>;
    case 'choice':
      return <div>{lab}<Seg opts={it.opts ?? []} v={v as string} onChange={onChange} /></div>;
    case 'nae': {
      const o = (v as Record<string, string>) ?? {};
      return <div>{lab}<Seg opts={CHOICES.nae} v={o.s} onChange={(x) => onChange({ ...o, s: x ?? '' })} />
        {o.s === 'Abnormal' && <input style={{ marginTop: 6 }} value={o.note ?? ''} onChange={(e) => onChange({ ...o, note: e.target.value })} placeholder="Describe the finding" />}</div>;
    }
    case 'pulse': {
      const o = (v as Record<string, string>) ?? {};
      return <div>{lab}<div className="grid g2">
        {(['R', 'L'] as const).map((side) => <div key={side}><span className="small muted">{side === 'R' ? 'Right' : 'Left'}</span><Seg opts={PULSE} v={o[side]} onChange={(x) => onChange({ ...o, [side]: x ?? '' })} /></div>)}
      </div></div>;
    }
    case 'vitals': {
      const o = (v as Record<string, string>) ?? {};
      return <div>{lab}<div className="grid g3">{VITALS.map((x) => <input key={x.k} inputMode={x.k === 'bp' ? 'text' : 'decimal'} value={o[x.k] ?? ''} placeholder={x.l} onChange={(e) => onChange({ ...o, [x.k]: e.target.value })} />)}</div></div>;
    }
    case 'num':
      return <div>{lab}<input inputMode="decimal" value={(v as string) ?? ''} onChange={(e) => onChange(e.target.value)} style={{ maxWidth: 200 }} /></div>;
    case 'dims': {
      const a = (v as string[]) ?? [];
      const names = ['Length', 'Breadth', 'Depth'].slice(0, it.n ?? 2);
      return <div>{lab}<div className={`grid ${names.length === 3 ? 'g3' : 'g2'}`}>{names.map((nm, i) =>
        <input key={nm} inputMode="decimal" value={a[i] ?? ''} placeholder={`${nm} (${it.unit ?? 'cm'})`} onChange={(e) => { const n = [...a]; n[i] = e.target.value; onChange(n); }} />)}</div></div>;
    }
    case 'check':
      return <label style={{ display: 'flex', gap: 10, alignItems: 'center', color: 'var(--ink)', margin: 0 }}><input type="checkbox" style={{ width: 22, height: 22 }} checked={!!v} onChange={(e) => onChange(e.target.checked)} />{it.label}</label>;
    case 'textarea':
      return <div>{lab}<textarea value={(v as string) ?? ''} onChange={(e) => onChange(e.target.value)} /></div>;
    default:
      return <div>{lab}<input value={(v as string) ?? ''} placeholder={it.ph ?? ''} onChange={(e) => onChange(e.target.value)} /></div>;
  }
}
