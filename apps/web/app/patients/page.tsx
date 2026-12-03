'use client';
import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { NewPatientForm as NewPatient } from '@/components/NewPatientForm';
import { useRouter, useSearchParams } from 'next/navigation';
import { useSession } from '@/lib/session';
import { supabase, friendlyError } from '@/lib/supabase';
import { ageSex } from '@/lib/format';

type Hit = { id: string; uhid: string; full_name: string; age_years: number | null; sex: string; phone: string | null;
  active_admission_id: string | null; ip_number: string | null; ward: string | null; bed: string | null };

export default function PatientsPage() {
  return <Suspense><Patients /></Suspense>;
}

function Patients() {
  const s = useSession();
  const params = useSearchParams();
  const router = useRouter();
  const [q, setQ] = useState(params.get('q') ?? '');
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [err, setErr] = useState('');
  const [showNew, setShowNew] = useState(params.get('new') === '1');

  useEffect(() => { setQ(params.get('q') ?? ''); setShowNew(params.get('new') === '1'); }, [params]);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) { setHits(null); return; }
    const t = setTimeout(async () => {
      const { data, error } = await supabase.rpc('search_patients', { p_query: term });
      if (error) setErr(friendlyError(error)); else { setErr(''); setHits(data as Hit[]); }
    }, 250);
    return () => clearTimeout(t);
  }, [q]);

  return (
    <div className="stack">
      {s.can('patient.write') && !showNew && <button className="teal" onClick={() => setShowNew(true)}>+ Register new patient</button>}

      {showNew ? (
        <NewPatient onCancel={() => { setShowNew(false); router.replace('/patients/'); }}
          onCreated={(id) => router.push(params.get('next') === 'opd' ? `/opd-visit/?p=${id}` : `/admit/?p=${id}&route=1`)} />
      ) : (
        <>
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by name, UHID, IP number or phone (at least 2 characters)" />
          {err && <div className="msg err">{err}</div>}
          {hits && hits.length === 0 && <p className="muted">No patient matches “{q}”.{s.can('patient.write') && <> <a href="#" onClick={(e) => { e.preventDefault(); setShowNew(true); }}>Register a new patient</a>.</>}</p>}
          {hits && hits.length > 0 && (
            <div className="mobile-list">
              {hits.map((h) => (
                <Link key={h.id} href={`/patient/?id=${h.id}`} className="mcard">
                  <div className="spread"><b>{h.full_name}</b><span className="muted small">{ageSex(h.age_years, h.sex)}</span></div>
                  <div className="muted small">UHID {h.uhid}{h.phone ? ` · ${h.phone}` : ''}</div>
                  <div style={{ marginTop: 4 }}>{h.active_admission_id ? <span className="badge teal">Admitted · IP {h.ip_number} · {h.bed ?? 'no bed'}</span> : <span className="muted small">Not admitted</span>}</div>
                </Link>
              ))}
            </div>
          )}
          {!hits && <p className="muted small">Start typing to search. Every patient has one record, linked to all their admissions.</p>}
        </>
      )}
    </div>
  );
}

