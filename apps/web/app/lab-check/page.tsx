'use client';
import Link from 'next/link';
import { useSession } from '@/lib/session';
import { supabase } from '@/lib/supabase';
import { useLive, must } from '@/lib/data';
import { fmtDate, fmtDateTime } from '@/lib/format';

type Row = { id: string; patient_id: string; report_date: string; report_type: string; method: string; created_at: string; draft: unknown[];
  patient: { full_name: string; uhid: string } | null };

/** Every uploaded report in the unit still waiting for a doctor to check it. */
export default function LabCheck() {
  const s = useSession();
  const q = useLive(async () => (await must(supabase.from('lab_reports').select('id, patient_id, report_date, report_type, method, created_at, draft, patient:patients(full_name, uhid)')
    .eq('unit_id', s.unit!.id).eq('status', 'pending').order('created_at'))) as unknown as Row[], ['lab_reports'], [s.unit?.id]);
  return (
    <div className="stack">
      <p className="small muted" style={{ margin: 0 }}>Values read from these reports are drafts. They join the patient’s serial table after a doctor checks them against the original.</p>
      {q.data?.length === 0 && <p className="muted">No reports waiting to be checked.</p>}
      <div className="mobile-list">
        {(q.data ?? []).map((r) => (
          <Link key={r.id} href={`/patient/?id=${r.patient_id}&tab=labs`} className="mcard">
            <div className="spread"><b>{r.patient?.full_name}</b><span className="muted small">UHID {r.patient?.uhid}</span></div>
            <div className="small">{r.report_type} · report {fmtDate(r.report_date)} · {r.draft.length} value{r.draft.length === 1 ? '' : 's'} read · {r.method === 'ocr' ? 'photo' : r.method === 'pdf_text' ? 'PDF' : 'typed'}</div>
            <div className="small muted">Uploaded {fmtDateTime(r.created_at)}</div>
          </Link>
        ))}
      </div>
    </div>
  );
}
