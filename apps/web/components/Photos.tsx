'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase, friendlyError } from '@/lib/supabase';
import { useSession } from '@/lib/session';
import { fmtDateTime } from '@/lib/format';

type Doc = { id: string; storage_path: string; caption: string | null; kind: string; created_at: string; author?: { full_name: string } | null; url?: string };
type Reading = { id: string; document_id: string; status: 'pending' | 'working' | 'done' | 'failed'; text: string | null; error: string | null; created_at: string; finished_at: string | null };

/** Shrink a phone photo to at most 1600 px on the long side, as JPEG, before upload. */
async function shrink(file: File): Promise<Blob> {
  if (!file.type.startsWith('image/')) return file;
  const img = await createImageBitmap(file);
  const k = Math.min(1, 1600 / Math.max(img.width, img.height));
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
  return await new Promise((res) => c.toBlob((b) => res(b ?? file), 'image/jpeg', 0.85));
}

/** Clinical photographs: private storage, viewable only by unit staff through short-lived links. */
export function Photos({ patientId, admissionId }: { patientId: string; admissionId?: string }) {
  const s = useSession();
  const [docs, setDocs] = useState<Doc[]>([]);
  const [caption, setCaption] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [big, setBig] = useState<Doc | null>(null);
  const [readings, setReadings] = useState<Record<string, Reading>>({});
  const [readErr, setReadErr] = useState('');
  const [copied, setCopied] = useState(false);
  const poll = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** Latest AI reading for each document of this patient. */
  const loadReadings = useCallback(async () => {
    const { data } = await supabase.from('document_readings').select('id, document_id, status, text, error, created_at, finished_at')
      .eq('patient_id', patientId).order('created_at', { ascending: false });
    const latest: Record<string, Reading> = {};
    ((data as Reading[]) ?? []).forEach((r) => { if (!latest[r.document_id]) latest[r.document_id] = r; });
    setReadings(latest);
    return latest;
  }, [patientId]);
  useEffect(() => { loadReadings(); }, [loadReadings]);
  useEffect(() => () => { if (poll.current) clearTimeout(poll.current); }, []);

  /** Check every 3 s until the reading finishes (the server gives up after 4 minutes). */
  const watch = useCallback((docId: string, tries = 0) => {
    if (poll.current) clearTimeout(poll.current);
    poll.current = setTimeout(async () => {
      const latest = await loadReadings();
      const r = latest[docId];
      if (r && (r.status === 'pending' || r.status === 'working') && tries < 90) watch(docId, tries + 1);
    }, 3000);
  }, [loadReadings]);

  const requestReading = async (d: Doc) => {
    setReadErr(''); setCopied(false);
    const { error } = await supabase.rpc('request_document_reading', { p_document: d.id });
    if (error) { setReadErr(friendlyError(error)); return; }
    await loadReadings();
    watch(d.id);
  };

  const load = useCallback(async () => {
    const { data } = await supabase.from('documents').select('*, author:staff!documents_created_by_fkey(full_name)').eq('patient_id', patientId).order('created_at', { ascending: false });
    const list = (data as Doc[]) ?? [];
    if (list.length) {
      const signed = await supabase.storage.from('clinical-files').createSignedUrls(list.map((d) => d.storage_path), 3600);
      (signed.data ?? []).forEach((x, i) => { list[i].url = x.signedUrl ?? undefined; });
    }
    setDocs(list);
  }, [patientId]);
  useEffect(() => { load(); }, [load]);

  const upload = async () => {
    if (!file || !s.unit) return;
    setBusy(true); setErr('');
    try {
      const blob = await shrink(file);
      const path = `${s.unit.id}/${patientId}/${crypto.randomUUID()}.${blob.type === 'application/pdf' ? 'pdf' : 'jpg'}`;
      const up = await supabase.storage.from('clinical-files').upload(path, blob, { contentType: blob.type || 'image/jpeg' });
      if (up.error) throw up.error;
      const ins = await supabase.from('documents').insert({ patient_id: patientId, admission_id: admissionId ?? null, unit_id: s.unit.id,
        kind: blob.type === 'application/pdf' ? 'document' : 'photo', storage_path: path, caption: caption.trim() || null });
      if (ins.error) throw ins.error;
      setFile(null); setCaption(''); load();
    } catch (e) { setErr(friendlyError(e)); }
    setBusy(false);
  };

  return (
    <div className="card stack">
      <h3>Photos and documents</h3>
      {s.can('ipd.write') && (
        <div className="stack" style={{ gap: 8 }}>
          <input type="file" accept="image/*,application/pdf" capture="environment" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          <input value={caption} onChange={(e) => setCaption(e.target.value)} placeholder="Caption, e.g. Wound on POD 3" />
          <button disabled={!file || busy} onClick={upload}>{busy ? 'Uploading…' : 'Upload'}</button>
          <p className="muted small" style={{ margin: 0 }}>Stored privately. Only unit staff can open them. Do not include the face unless clinically needed.</p>
        </div>
      )}
      {err && <div className="msg err">{err}</div>}
      {docs.length === 0 ? <p className="muted small">No photos yet.</p> : (
        <div className="grid g3">
          {docs.map((d) => (
            <button key={d.id} className="ghost" style={{ padding: 4, display: 'flex', flexDirection: 'column', gap: 4, fontWeight: 400, textAlign: 'left' }} onClick={() => { setBig(d); setReadErr(''); setCopied(false); const r = readings[d.id]; if (r && (r.status === 'pending' || r.status === 'working')) watch(d.id); }}>
              {d.kind === 'photo' && d.url ? <img src={d.url} alt={d.caption ?? 'Clinical photo'} style={{ width: '100%', aspectRatio: '1', objectFit: 'cover', borderRadius: 6 }} />
                : <span style={{ aspectRatio: '1', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#eef1f5', borderRadius: 6 }}>PDF</span>}
              <span className="small" style={{ lineHeight: 1.3 }}>{d.caption ?? '—'}<br /><span className="muted">{fmtDateTime(d.created_at)}</span>
                {readings[d.id]?.status === 'done' && <><br /><span className="badge ok">Text read</span></>}</span>
            </button>
          ))}
        </div>
      )}
      {big && (() => {
        const r = readings[big.id];
        const busyReading = r && (r.status === 'pending' || r.status === 'working');
        return (
          <div onClick={() => setBig(null)} style={{ position: 'fixed', inset: 0, background: 'rgba(10,20,35,.92)', zIndex: 50, display: 'flex', flexDirection: 'column', alignItems: 'center', padding: 16, gap: 10, overflowY: 'auto' }}>
            {big.kind === 'photo' ? <img src={big.url} alt={big.caption ?? ''} style={{ maxWidth: '100%', maxHeight: r?.status === 'done' ? '55vh' : '72vh', borderRadius: 8, flex: 'none' }} />
              : <a href={big.url} target="_blank" rel="noreferrer" className="btn" onClick={(e) => e.stopPropagation()}>Open PDF</a>}
            <div style={{ color: '#fff', textAlign: 'center' }}>{big.caption}<br /><span style={{ opacity: .7, fontSize: 13 }}>{fmtDateTime(big.created_at)} · {big.author?.full_name}</span></div>
            <div onClick={(e) => e.stopPropagation()} className="card stack" style={{ width: '100%', maxWidth: 720, gap: 8, flex: 'none' }}>
              {r?.status === 'done' && r.text ? (
                <>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <strong>Text read from this {big.kind === 'photo' ? 'photo' : 'document'}</strong>
                    <span style={{ display: 'flex', gap: 6 }}>
                      <button className="ghost" style={{ padding: '4px 10px' }} onClick={async () => { await navigator.clipboard?.writeText(r.text ?? ''); setCopied(true); }}>{copied ? 'Copied' : 'Copy'}</button>
                      {s.can('ipd.write') && <button className="ghost" style={{ padding: '4px 10px' }} onClick={() => requestReading(big)}>Read again</button>}
                    </span>
                  </div>
                  <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', margin: 0, fontFamily: 'inherit', fontSize: 14, lineHeight: 1.45, maxHeight: '45vh', overflowY: 'auto' }}>{r.text}</pre>
                  <p className="muted small" style={{ margin: 0 }}>Read by AI {r.finished_at ? `on ${fmtDateTime(r.finished_at)}` : ''}. Check it against the photo before relying on it.</p>
                </>
              ) : busyReading ? (
                <p style={{ margin: 0 }}>Reading the {big.kind === 'photo' ? 'photo' : 'document'}… this usually takes under a minute.</p>
              ) : (
                <>
                  {r?.status === 'failed' && <div className="msg err">{r.error ?? 'The reading failed.'}</div>}
                  {s.can('ipd.write') ? (
                    <>
                      <button onClick={() => requestReading(big)}>{r?.status === 'failed' ? 'Try again' : `Read this ${big.kind === 'photo' ? 'photo' : 'document'}`}</button>
                      <p className="muted small" style={{ margin: 0 }}>Turns handwriting and print into text on this page. The file is sent to an outside AI service (Anthropic) to be read.</p>
                    </>
                  ) : <p className="muted small" style={{ margin: 0 }}>No text has been read from this yet.</p>}
                </>
              )}
              {readErr && <div className="msg err">{readErr}</div>}
            </div>
            <button className="ghost" onClick={() => setBig(null)}>Close</button>
          </div>
        );
      })()}
    </div>
  );
}
