'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useSession } from '@/lib/session';
import { supabase, friendlyError } from '@/lib/supabase';
import { fmtDate } from '@/lib/format';

type Dx = { id: string; kind: string; description: string; created_at: string };

/** Diagnoses for one admission: list plus an add form for anyone with ipd.write
 *  (interns included). Used on the Dashboard ("+ Add diagnosis") and the Registration tab. */
export function Diagnoses({ admissionId, onChanged }: { admissionId: string; onChanged?: () => void }) {
  const s = useSession();
  const [rows, setRows] = useState<Dx[]>([]);
  const load = useCallback(async () => {
    const { data } = await supabase.from('diagnoses').select('*').eq('admission_id', admissionId).order('created_at', { ascending: false });
    setRows((data as Dx[]) ?? []);
  }, [admissionId]);
  useEffect(() => { load(); }, [load]);
  const [text, setText] = useState(''); const [kind, setKind] = useState('final'); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const add = async (e: FormEvent) => {
    e.preventDefault();
    if (!text.trim()) return;
    setBusy(true);
    const { error } = await supabase.from('diagnoses').insert({ admission_id: admissionId, kind, description: text.trim() });
    setBusy(false);
    if (error) setErr(friendlyError(error)); else { setText(''); setErr(''); load(); onChanged?.(); }
  };
  return (
    <div className="card stack">
      <h3>Diagnosis</h3>
      {rows.length === 0 ? <p className="muted small">None recorded.</p> : rows.map((d) => (
        <div key={d.id} className="small"><span className={`badge ${d.kind === 'final' ? 'navy' : ''}`}>{d.kind}</span> {d.description} <span className="muted">· {fmtDate(d.created_at)}</span></div>
      ))}
      {s.can('ipd.write') && (
        <form className="row" onSubmit={add} style={{ flexWrap: 'nowrap' }}>
          <select value={kind} onChange={(e) => setKind(e.target.value)} style={{ width: 130 }}><option value="final">Final</option><option value="provisional">Provisional</option><option value="secondary">Secondary</option></select>
          <input required value={text} onChange={(e) => setText(e.target.value)} placeholder="Add diagnosis" />
          <button className="ghost" disabled={busy}>Add</button>
        </form>
      )}
      {err && <div className="msg err">{err}</div>}
    </div>
  );
}
