'use client';
import { useEffect, useMemo, useState } from 'react';
import { useSession } from '@/lib/session';
import { supabase, friendlyError } from '@/lib/supabase';
import { useLive, must } from '@/lib/data';
import { usePersonnel } from '@/lib/personnel';
import { fmtDateTime, istInputToIso } from '@/lib/format';
import { PREOP_ITEMS, type Booking } from '@/lib/workflow';
import {
  ORDER_CATEGORY, ORDER_STATUS, DIETS, ROUTES, FREQUENCIES, INVESTIGATIONS, NURSING, OTHER_ORDERS, SPECIALTIES, PREOP_ORDERS, type OrderRow,
} from '@/lib/clinical';

/** Live orders of one admission (all statuses), newest first. */
export function useOrders(admissionId?: string | null) {
  return useLive(async () => (admissionId
    ? (await must(supabase.from('v_order_board').select('*').eq('admission_id', admissionId).order('created_at', { ascending: false }))) as OrderRow[]
    : []), ['orders'], [admissionId]);
}

const CAT_CLASS: Record<string, string> = { medication: 'teal', investigation: 'navy', preop: 'warn', diet: '', nursing: '', other: '' };

/** Active orders first (overdue on top, in red), with Done / Change / Stop. History lists everything ever ordered. */
export function OrderList({ orders, mode, onChanged }: { orders: OrderRow[]; mode: 'active' | 'history'; onChanged: () => void }) {
  const s = useSession();
  const [err, setErr] = useState('');
  const [open, setOpen] = useState<{ id: string; act: 'done' | 'change' | 'stop' } | null>(null);
  const rows = useMemo(() => {
    const r = mode === 'active' ? orders.filter((o) => o.status === 'active') : orders;
    return [...r].sort((a, b) => Number(b.overdue) - Number(a.overdue) || (mode === 'active' ? (a.due_at ?? '9').localeCompare(b.due_at ?? '9') : 0) || b.created_at.localeCompare(a.created_at));
  }, [orders, mode]);
  const run = async (p: PromiseLike<{ error: unknown }>) => {
    setErr(''); const { error } = await p;
    if (error) setErr(friendlyError(error)); else { setOpen(null); onChanged(); }
  };
  if (!rows.length) return <p className="muted small" style={{ margin: 0 }}>{mode === 'active' ? 'No active orders.' : 'No orders yet.'}</p>;
  return (
    <div className="stack" style={{ gap: 8 }}>
      {err && <div className="msg err">{err}</div>}
      {rows.map((o) => (
        <div key={o.id} style={{ borderLeft: `4px solid ${o.overdue ? 'var(--bad)' : o.status === 'active' ? 'var(--teal)' : 'var(--line)'}`, background: o.overdue ? '#fdf3f2' : '#fff', border: '1px solid var(--line)', borderRadius: 6, padding: '8px 10px' }}>
          <div className="spread" style={{ alignItems: 'flex-start' }}>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div className="row" style={{ gap: 6 }}>
                <span className={`badge ${CAT_CLASS[o.category] ?? ''}`}>{ORDER_CATEGORY[o.category]}</span>
                {o.overdue && <span className="badge bad">Overdue</span>}
                {o.status !== 'active' && <span className={`badge ${o.status === 'completed' ? 'ok' : ''}`}>{ORDER_STATUS[o.status]}</span>}
              </div>
              <div style={{ fontWeight: 600, marginTop: 3, textDecoration: o.status === 'discontinued' || o.status === 'modified' ? 'line-through' : undefined }}>
                {o.label}{o.details?.value ? ` · ${o.details.value}` : ''}{o.details?.outcome ? ` · ${o.details.outcome.replace('_', ' ')}` : ''}
              </div>
              {o.instructions && <div className="small">{o.instructions}</div>}
              <div className="small muted">
                Ordered {fmtDateTime(o.created_at)} by {o.ordered_by_name ?? '—'}
                {o.due_at ? ` · due ${fmtDateTime(o.due_at)}` : ''}{o.assigned_name ? ` · for ${o.assigned_name}` : ''}
              </div>
              {o.status === 'completed' && <div className="small muted">Done {fmtDateTime(o.completed_at)} by {o.completed_by_name}{o.completion_note ? ` · ${o.completion_note}` : ''}</div>}
              {(o.status === 'discontinued' || o.status === 'modified') && <div className="small muted">{o.status === 'modified' ? 'Changed' : 'Stopped'} {fmtDateTime(o.discontinued_at)} by {o.discontinued_by_name} · {o.status_reason}</div>}
              {o.replaces_id && <div className="small muted">Replaces an earlier order</div>}
            </div>
          </div>
          {o.status === 'active' && !open && (
            <div className="row" style={{ gap: 6, marginTop: 6 }}>
              {s.can('task.update') && <button className="teal" style={{ padding: '6px 14px' }} onClick={() => setOpen({ id: o.id, act: 'done' })}>Done</button>}
              {s.can('ipd.write') && <button className="ghost" style={{ padding: '6px 12px' }} onClick={() => setOpen({ id: o.id, act: 'change' })}>Change</button>}
              {s.can('ipd.write') && <button className="ghost" style={{ padding: '6px 12px', color: 'var(--bad)' }} onClick={() => setOpen({ id: o.id, act: 'stop' })}>Stop</button>}
            </div>
          )}
          {open?.id === o.id && open.act === 'done' && <DoneForm o={o} onCancel={() => setOpen(null)} onSave={(p) => run(supabase.rpc('complete_order', { p_order: o.id, p }))} />}
          {open?.id === o.id && open.act === 'stop' && <ReasonForm label="Reason for stopping" onCancel={() => setOpen(null)} onSave={(r) => run(supabase.rpc('discontinue_order', { p_order: o.id, p_reason: r }))} />}
          {open?.id === o.id && open.act === 'change' && <ChangeForm o={o} onCancel={() => setOpen(null)} onSave={(p, r) => run(supabase.rpc('modify_order', { p_order: o.id, p, p_reason: r }))} />}
        </div>
      ))}
    </div>
  );
}

function DoneForm({ o, onSave, onCancel }: { o: OrderRow; onSave: (p: Record<string, string>) => void; onCancel: () => void }) {
  const def = PREOP_ORDERS.find((x) => o.category === 'preop' && x.k === o.subtype);
  const [note, setNote] = useState(''); const [outcome, setOutcome] = useState('');
  return (
    <div className="stack" style={{ gap: 6, marginTop: 8 }}>
      {def?.outcomes && <div className="row" style={{ gap: 6 }}>{def.outcomes.map((x) => <button key={x.v} type="button" className={outcome === x.v ? 'teal' : 'ghost'} onClick={() => setOutcome(x.v)}>{x.label}</button>)}</div>}
      <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional), e.g. sample sent 7:30 am" />
      <div className="row" style={{ gap: 6 }}>
        <button disabled={!!def?.outcomes && !outcome} onClick={() => onSave({ note, ...(outcome ? { outcome } : {}) })}>Mark completed</button>
        <button className="ghost" onClick={onCancel}>Cancel</button>
      </div>
      {def?.sync && <p className="small muted" style={{ margin: 0 }}>This also updates the patient’s OT booking checklist.</p>}
    </div>
  );
}

function ReasonForm({ label, onSave, onCancel }: { label: string; onSave: (r: string) => void; onCancel: () => void }) {
  const [r, setR] = useState('');
  return (
    <div className="stack" style={{ gap: 6, marginTop: 8 }}>
      <input value={r} onChange={(e) => setR(e.target.value)} placeholder={label} autoFocus />
      <div className="row" style={{ gap: 6 }}><button className="danger" disabled={r.trim().length < 2} onClick={() => onSave(r)}>Stop order</button><button className="ghost" onClick={onCancel}>Cancel</button></div>
    </div>
  );
}

function ChangeForm({ o, onSave, onCancel }: { o: OrderRow; onSave: (p: Record<string, unknown>, reason: string) => void; onCancel: () => void }) {
  const [item, setItem] = useState(o.item);
  const [d, setD] = useState<Record<string, string>>({ ...o.details });
  const [ins, setIns] = useState(o.instructions ?? '');
  const [reason, setReason] = useState('');
  const isMed = o.category === 'medication';
  return (
    <div className="stack" style={{ gap: 6, marginTop: 8 }}>
      <input value={item} onChange={(e) => setItem(e.target.value)} />
      {isMed && <div className="grid g2">
        <input value={d.dose ?? ''} onChange={(e) => setD({ ...d, dose: e.target.value })} placeholder="Dose" />
        <select value={d.route ?? ''} onChange={(e) => setD({ ...d, route: e.target.value })}><option value="">Route</option>{ROUTES.map((r) => <option key={r}>{r}</option>)}</select>
        <select value={d.frequency ?? ''} onChange={(e) => setD({ ...d, frequency: e.target.value })}><option value="">Frequency</option>{FREQUENCIES.map((r) => <option key={r}>{r}</option>)}</select>
        <input value={d.duration ?? ''} onChange={(e) => setD({ ...d, duration: e.target.value })} placeholder="Duration, e.g. 5 days" />
      </div>}
      {!isMed && d.value !== undefined && <input value={d.value} onChange={(e) => setD({ ...d, value: e.target.value })} />}
      <input value={ins} onChange={(e) => setIns(e.target.value)} placeholder="Instructions" />
      <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason for the change (required)" />
      <div className="row" style={{ gap: 6 }}>
        <button disabled={reason.trim().length < 2} onClick={() => onSave({ item, details: d, instructions: ins }, reason)}>Save change</button>
        <button className="ghost" onClick={onCancel}>Cancel</button>
      </div>
      <p className="small muted" style={{ margin: 0 }}>The original order is kept in the history, marked “Changed”.</p>
    </div>
  );
}

// ---------------------------------------------------------------- Add orders
type Draft = { category: string; subtype?: string; item: string; details?: Record<string, string>; instructions?: string };

/** Order entry: Diet · Medication · Investigations · Nursing / ward · Other. Several orders can be added before saving. */
export function AddOrders({ admissionId, onDone, onCancel }: { admissionId: string; onDone: () => void; onCancel: () => void }) {
  const s = useSession();
  const people = usePersonnel(s.unit?.id).filter((p) => ['pg', 'senior_resident', 'intern'].includes(p.category));
  const [tab, setTab] = useState('diet');
  const [cart, setCart] = useState<Draft[]>([]);
  const [due, setDue] = useState(''); const [assign, setAssign] = useState('');
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const add = (d: Draft) => setCart((c) => [...c, d]);

  const save = async () => {
    setErr(''); setBusy(true);
    for (const d of cart) {
      const { error } = await supabase.rpc('place_order', { p_admission: admissionId, p: { ...d, due_at: due ? istInputToIso(due) : null, assigned_person_id: assign || null } });
      if (error) { setErr(`${d.item}: ${friendlyError(error)}`); setBusy(false); return; }
    }
    setBusy(false); setCart([]); onDone();
  };

  return (
    <div className="card stack" style={{ gap: 10 }}>
      <div className="spread"><h3 style={{ margin: 0 }}>Add orders</h3><button className="ghost" style={{ padding: '4px 10px' }} onClick={onCancel}>Close</button></div>
      <div className="tabs">
        {[['diet', 'Diet'], ['medication', 'Medication'], ['investigation', 'Investigations'], ['nursing', 'Nursing / ward'], ['other', 'Other']].map(([k, l]) =>
          <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>)}
      </div>
      {tab === 'diet' && <DietEntry onAdd={add} />}
      {tab === 'medication' && <MedEntry onAdd={add} />}
      {tab === 'investigation' && <InvxEntry onAdd={add} />}
      {tab === 'nursing' && <NursingEntry onAdd={add} />}
      {tab === 'other' && <OtherEntry onAdd={add} />}

      {cart.length > 0 && (
        <div className="stack" style={{ gap: 6, borderTop: '1px solid var(--line)', paddingTop: 10 }}>
          <b className="small">To be ordered · {cart.length}</b>
          {cart.map((d, i) => (
            <div key={i} className="spread small"><span><span className="badge">{ORDER_CATEGORY[d.category]}</span> {d.item}{d.details?.dose ? ` ${d.details.dose}` : ''}{d.details?.route ? ` ${d.details.route}` : ''}{d.details?.frequency ? ` ${d.details.frequency}` : ''}{d.details?.duration ? ` × ${d.details.duration}` : ''}{d.details?.value ? ` · ${d.details.value}` : ''}{d.instructions ? ` · ${d.instructions}` : ''}</span>
              <button className="ghost" style={{ padding: '2px 8px' }} onClick={() => setCart(cart.filter((_, j) => j !== i))}>Remove</button></div>
          ))}
          <div className="grid g2">
            <div className="field"><label>Due by (optional)</label><input type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} /></div>
            {s.can('task.assign') && <div className="field"><label>Assign to (optional)</label><select value={assign} onChange={(e) => setAssign(e.target.value)}><option value="">—</option>
              {people.map((p) => <option key={p.id} value={p.id}>{p.full_name}</option>)}</select></div>}
          </div>
          {err && <div className="msg err">{err}</div>}
          <button className="teal" disabled={busy} onClick={save} style={{ padding: 12 }}>{busy ? 'Saving…' : `Save ${cart.length} order${cart.length === 1 ? '' : 's'}`}</button>
        </div>
      )}
    </div>
  );
}

function DietEntry({ onAdd }: { onAdd: (d: Draft) => void }) {
  const [custom, setCustom] = useState('');
  return (
    <div className="stack" style={{ gap: 8 }}>
      <div className="grid g2">{DIETS.map((x) => <button key={x} type="button" className="ghost" onClick={() => onAdd({ category: 'diet', item: x })}>{x}</button>)}</div>
      <div className="row" style={{ flexWrap: 'nowrap' }}><input value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="Custom diet instruction" />
        <button type="button" disabled={!custom.trim()} onClick={() => { onAdd({ category: 'diet', item: 'Custom diet', instructions: custom.trim() }); setCustom(''); }}>Add</button></div>
    </div>
  );
}

function MedEntry({ onAdd }: { onAdd: (d: Draft) => void }) {
  const blank = { drug: '', dose: '', route: 'IV', frequency: 'BD', duration: '', instructions: '' };
  const [f, setF] = useState(blank);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  return (
    <div className="stack" style={{ gap: 8 }}>
      <div className="field"><label className="req">Drug name</label><input value={f.drug} onChange={set('drug')} placeholder="e.g. Inj. Ceftriaxone" /></div>
      <div className="grid g2">
        <div className="field"><label>Dose</label><input value={f.dose} onChange={set('dose')} placeholder="e.g. 1 g" /></div>
        <div className="field"><label>Route</label><select value={f.route} onChange={set('route')}>{ROUTES.map((r) => <option key={r}>{r}</option>)}</select></div>
        <div className="field"><label>Frequency</label><select value={f.frequency} onChange={set('frequency')}>{FREQUENCIES.map((r) => <option key={r}>{r}</option>)}</select></div>
        <div className="field"><label>Duration</label><input value={f.duration} onChange={set('duration')} placeholder="e.g. 5 days" /></div>
      </div>
      <div className="field"><label>Special instructions</label><input value={f.instructions} onChange={set('instructions')} placeholder="e.g. after test dose" /></div>
      <button type="button" disabled={!f.drug.trim()} onClick={() => { onAdd({ category: 'medication', item: f.drug.trim(), details: { dose: f.dose, route: f.route, frequency: f.frequency, duration: f.duration }, instructions: f.instructions }); setF(blank); }}>Add medication</button>
    </div>
  );
}

function InvxEntry({ onAdd }: { onAdd: (d: Draft) => void }) {
  const [pick, setPick] = useState<Record<string, string>>({});
  const [custom, setCustom] = useState({ grp: 'blood', name: '' });
  return (
    <div className="stack" style={{ gap: 10 }}>
      {Object.entries(INVESTIGATIONS).map(([g, x]) => (
        <div key={g}>
          <label>{x.label}</label>
          <div className="row" style={{ gap: 6 }}>{x.items.map((i) => (
            <button key={i} type="button" className={pick[i] ? 'teal' : 'ghost'} style={{ padding: '6px 10px', fontWeight: 500 }} onClick={() => setPick((p) => { const n = { ...p }; if (n[i]) delete n[i]; else n[i] = g; return n; })}>{i}</button>
          ))}</div>
        </div>
      ))}
      <div className="row" style={{ flexWrap: 'nowrap', gap: 6 }}>
        <select value={custom.grp} onChange={(e) => setCustom({ ...custom, grp: e.target.value })} style={{ width: 120 }}>{Object.entries(INVESTIGATIONS).map(([g, x]) => <option key={g} value={g}>{x.label}</option>)}</select>
        <input value={custom.name} onChange={(e) => setCustom({ ...custom, name: e.target.value })} placeholder="Other test" />
      </div>
      <button type="button" disabled={!Object.keys(pick).length && !custom.name.trim()} onClick={() => {
        Object.entries(pick).forEach(([i, g]) => onAdd({ category: 'investigation', subtype: g, item: i }));
        if (custom.name.trim()) onAdd({ category: 'investigation', subtype: custom.grp, item: custom.name.trim() });
        setPick({}); setCustom({ ...custom, name: '' });
      }}>Add {Object.keys(pick).length + (custom.name.trim() ? 1 : 0) || ''} investigation(s)</button>
      <p className="small muted" style={{ margin: 0 }}>Investigations also appear in the pending-investigations list.</p>
    </div>
  );
}

function NursingEntry({ onAdd }: { onAdd: (d: Draft) => void }) {
  const [k, setK] = useState(NURSING[0].k); const [v, setV] = useState(''); const [ins, setIns] = useState('');
  const def = NURSING.find((x) => x.k === k)!;
  return (
    <div className="stack" style={{ gap: 8 }}>
      <div className="grid g2">{NURSING.map((x) => <button key={x.k} type="button" className={k === x.k ? 'teal' : 'ghost'} onClick={() => { setK(x.k); setV(''); }}>{x.label}</button>)}</div>
      {def.options && <div className="row" style={{ gap: 6 }}>{def.options.map((o) => <button key={o} type="button" className={v === o ? 'teal' : 'ghost'} style={{ padding: '6px 10px', fontWeight: 500 }} onClick={() => setV(o)}>{o}</button>)}</div>}
      <input value={ins} onChange={(e) => setIns(e.target.value)} placeholder={def.k === 'custom' ? 'Write the instruction' : 'More detail (optional)'} />
      <button type="button" disabled={def.k === 'custom' ? !ins.trim() : !v && !ins.trim()} onClick={() => { onAdd({ category: 'nursing', subtype: k, item: def.label, details: v ? { value: v } : {}, instructions: ins.trim() }); setV(''); setIns(''); }}>Add instruction</button>
    </div>
  );
}

function OtherEntry({ onAdd }: { onAdd: (d: Draft) => void }) {
  const [k, setK] = useState('opinion'); const [v, setV] = useState(''); const [ins, setIns] = useState('');
  const def = OTHER_ORDERS.find((x) => x.k === k)!;
  return (
    <div className="stack" style={{ gap: 8 }}>
      <div className="grid g2">{OTHER_ORDERS.map((x) => <button key={x.k} type="button" className={k === x.k ? 'teal' : 'ghost'} onClick={() => { setK(x.k); setV(''); }}>{x.label}</button>)}</div>
      {k === 'opinion' ? <select value={v} onChange={(e) => setV(e.target.value)}><option value="">Which specialty?</option>{SPECIALTIES.map((x) => <option key={x}>{x}</option>)}</select>
        : k === 'transfusion' ? <input value={v} onChange={(e) => setV(e.target.value)} placeholder="e.g. 1 unit PRBC" />
        : <input value={v} onChange={(e) => setV(e.target.value)} placeholder={k === 'procedure' ? 'e.g. Ryle’s tube insertion' : k === 'physio' ? 'e.g. Chest physiotherapy' : 'Order'} />}
      <input value={ins} onChange={(e) => setIns(e.target.value)} placeholder="Reason / instructions (optional)" />
      <button type="button" disabled={!v.trim()} onClick={() => { onAdd({ category: 'other', subtype: k, item: k === 'custom' || k === 'procedure' ? v.trim() : def.label, details: k === 'custom' || k === 'procedure' ? {} : { value: v.trim() }, instructions: ins.trim() }); setV(''); setIns(''); }}>Add</button>
    </div>
  );
}

// ---------------------------------------------------------------- Pre-op orders
/** Pre-operative order checklist. Items already ordered show their status; the rest can be ticked and ordered together.
 *  PAC, physician fitness, crossmatch and consent, when marked done, also tick the OT booking checklist. */
export function PreopOrders({ admissionId, patientId, plannedProcedure, orders, onDone, onCancel }: {
  admissionId: string; patientId: string; plannedProcedure: string | null; orders: OrderRow[]; onDone: () => void; onCancel: () => void;
}) {
  const s = useSession();
  const existing = new Map(orders.filter((o) => o.category === 'preop' && (o.status === 'active' || o.status === 'completed')).map((o) => [o.subtype ?? '', o]));
  const [pick, setPick] = useState<Record<string, boolean>>({});
  const [val, setVal] = useState<Record<string, string>>({ procedure: plannedProcedure ?? '' });
  const [booking, setBooking] = useState<Booking | null>(null);
  const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  useEffect(() => {
    supabase.from('surgery_waitlist').select('*').eq('patient_id', patientId).in('list_type', ['major', 'minor']).in('status', ['waiting', 'scheduled', 'postponed'])
      .order('created_at', { ascending: false }).limit(1).maybeSingle().then(({ data }) => setBooking(data as Booking | null));
  }, [patientId, orders.length]);

  const save = async () => {
    setErr(''); setBusy(true);
    for (const it of PREOP_ORDERS.filter((x) => pick[x.k])) {
      const v = (val[it.k] ?? '').trim();
      const { error } = await supabase.rpc('place_order', { p_admission: admissionId, p: {
        category: 'preop', subtype: it.k, item: it.label,
        details: v ? { value: it.field === 'datetime' ? new Date(istInputToIso(v)).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : v } : {},
        due_at: it.field === 'datetime' && v ? istInputToIso(v) : null } });
      if (error) { setErr(`${it.label}: ${friendlyError(error)}`); setBusy(false); return; }
    }
    if (pick.procedure && val.procedure?.trim()) await supabase.from('admissions').update({ planned_procedure: val.procedure.trim() }).eq('id', admissionId);
    setBusy(false); setPick({}); onDone();
  };
  const n = Object.values(pick).filter(Boolean).length;

  return (
    <div className="card stack" style={{ gap: 10 }}>
      <div className="spread"><h3 style={{ margin: 0 }}>Pre-op orders</h3><button className="ghost" style={{ padding: '4px 10px' }} onClick={onCancel}>Close</button></div>
      {booking && <div className="small">OT booking: <b>{booking.planned_procedure}</b> · {PREOP_ITEMS.map((i) => <span key={i.k} className={`badge ${i.ok(booking) ? 'ok' : 'warn'}`} style={{ marginRight: 4 }}>{i.ok(booking) ? '✓' : '•'} {i.label.replace(' complete', '').replace('Anaesthesia fitness (PAC)', 'PAC')}</span>)}</div>}
      {PREOP_ORDERS.map((it) => {
        const ex = existing.get(it.k);
        return (
          <div key={it.k} style={{ borderBottom: '1px solid #edf0f4', paddingBottom: 8 }}>
            <div className="spread">
              {ex ? <span><span className={`badge ${ex.status === 'completed' ? 'ok' : ex.overdue ? 'bad' : 'warn'}`}>{ex.status === 'completed' ? '✓ Done' : 'Ordered'}</span> <b>{it.label}</b>{ex.details?.value ? ` · ${ex.details.value}` : ''}{ex.details?.outcome ? ` · ${ex.details.outcome.replace('_', ' ')}` : ''}</span>
                : <label style={{ display: 'flex', gap: 8, alignItems: 'center', margin: 0, color: 'var(--ink)', fontWeight: 600 }}>
                    <input type="checkbox" style={{ width: 22, height: 22 }} disabled={!s.can('ipd.write')} checked={!!pick[it.k]} onChange={(e) => setPick({ ...pick, [it.k]: e.target.checked })} />{it.label}</label>}
              {it.sync && <span className="small muted">links to OT checklist</span>}
            </div>
            {!ex && pick[it.k] && it.field && (it.field === 'datetime'
              ? <input type="datetime-local" style={{ marginTop: 6 }} value={val[it.k] ?? ''} onChange={(e) => setVal({ ...val, [it.k]: e.target.value })} />
              : <input style={{ marginTop: 6 }} value={val[it.k] ?? ''} onChange={(e) => setVal({ ...val, [it.k]: e.target.value })} placeholder={it.k === 'antibiotic' ? 'e.g. Inj. Cefazolin 1 g IV at induction' : it.k === 'crossmatch' ? 'e.g. 2 units PRBC reserved' : it.k === 'physician' ? 'Which specialty?' : ''} />)}
          </div>
        );
      })}
      {err && <div className="msg err">{err}</div>}
      {s.can('ipd.write') && <button className="teal" disabled={!n || busy} onClick={save} style={{ padding: 12 }}>{busy ? 'Saving…' : `Order ${n || ''} selected`}</button>}
      <p className="small muted" style={{ margin: 0 }}>Ordered items appear in Active orders, where they are marked done.</p>
    </div>
  );
}
