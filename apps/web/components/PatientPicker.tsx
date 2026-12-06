'use client';
import { useEffect, useState } from 'react';
import { supabase, friendlyError } from '@/lib/supabase';
import { useSession } from '@/lib/session';
import { ageSex } from '@/lib/format';
import { NewPatientForm } from './NewPatientForm';

export type Pat = { id: string; uhid: string; full_name: string; age_years: number | null; sex: string; phone: string | null;
  op_number?: string | null; comorbidities?: string[]; allergy_status?: string | null; allergies?: string | null };
type Hit = Pat & { active_admission_id: string | null; ip_number: string | null; ward: string | null; bed: string | null };

export async function loadPatient(id: string): Promise<Pat | null> {
  const { data } = await supabase.from('patients').select('id, uhid, full_name, age_years, sex, phone, op_number, comorbidities, allergy_status, allergies').eq('id', id).maybeSingle();
  return (data as Pat) ?? null;
}

/** Find an existing patient by name, UHID, IP number or phone — or register a new one here.
 *  Every module uses the one patient record this returns. */
export function PatientPicker({ onPick, admittedOnly }: { onPick: (p: Pat & { ip_number?: string | null; admission_id?: string | null }) => void; admittedOnly?: boolean }) {
  const s = useSession();
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [err, setErr] = useState('');
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) { setHits(null); return; }
    const t = setTimeout(async () => {
      const { data, error } = await supabase.rpc('search_patients', { p_query: term });
      if (error) setErr(friendlyError(error)); else { setErr(''); setHits(((data as Hit[]) ?? []).filter((h) => !admittedOnly || h.active_admission_id)); }
    }, 250);
    return () => clearTimeout(t);
  }, [q, admittedOnly]);

  if (adding) return (
    <div className="card stack" style={{ gap: 10 }}>
      <h3 style={{ margin: 0 }}>Register new patient</h3>
      <NewPatientForm compact onCancel={() => setAdding(false)} onCreated={async (id) => { const p = await loadPatient(id); if (p) onPick(p); setAdding(false); }} />
    </div>
  );

  return (
    <div className="stack" style={{ gap: 8 }}>
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search patient: name, UHID, IP number or mobile" autoFocus />
      {err && <div className="msg err">{err}</div>}
      {hits && hits.length === 0 && <p className="muted small" style={{ margin: 0 }}>No patient matches “{q}”.</p>}
      {hits && hits.length > 0 && (
        <div className="mobile-list">
          {hits.slice(0, 12).map((h) => (
            <button key={h.id} type="button" className="mcard" style={{ textAlign: 'left', fontWeight: 400 }}
              onClick={async () => { const p = await loadPatient(h.id); if (p) onPick({ ...p, ip_number: h.ip_number, admission_id: h.active_admission_id }); }}>
              <div className="spread"><b>{h.full_name}</b><span className="muted small">{ageSex(h.age_years, h.sex)}</span></div>
              <div className="muted small">UHID {h.uhid}{h.phone ? ` · ${h.phone}` : ''}{h.active_admission_id ? ` · Admitted · IP ${h.ip_number}${h.bed ? ` · ${h.bed}` : ''}` : ''}</div>
            </button>
          ))}
        </div>
      )}
      {!admittedOnly && (s.can('patient.write') || s.can('ipd.admit')) && <button type="button" className="ghost" onClick={() => setAdding(true)}>+ New patient (not registered yet)</button>}
    </div>
  );
}

/** One line showing the chosen patient, with a Change button. Details come from the record; they are not typed again. */
export function PatientStrip({ p, onChange }: { p: Pat & { ip_number?: string | null }; onChange?: () => void }) {
  return (
    <div className="msg info" style={{ display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
      <span><b>{p.full_name}</b> · {ageSex(p.age_years, p.sex)} · UHID {p.uhid}{p.ip_number ? ` · IP ${p.ip_number}` : ''}{p.phone ? ` · ${p.phone}` : ''}</span>
      {onChange && <button type="button" className="ghost" style={{ padding: '4px 10px' }} onClick={onChange}>Change</button>}
    </div>
  );
}
