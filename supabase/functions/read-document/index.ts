// Surgery Unit OS · read-document
// Reads ONE uploaded photo or PDF that a unit member asked to have read (public.request_document_reading),
// sends it to Anthropic's API and stores the transcription in public.document_readings.
// Called by the database (pg_net) with { reading_id }. It only ever works on a reading that is still 'pending'
// and less than 4 minutes old, so calling it from anywhere else can do nothing new.
// Secrets: ANTHROPIC_API_KEY (required), READER_MODEL (optional). SUPABASE_URL and
// SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
import Anthropic from 'npm:@anthropic-ai/sdk@1.17.0';
import { createClient } from 'npm:@supabase/supabase-js@2';
import { encodeBase64 } from 'jsr:@std/encoding@1/base64';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false },
});

const SYSTEM = `You transcribe photographs and scans of hospital clinical documents (handwritten or printed) for a
general surgery unit in India: trauma sheets, case sheets, referral notes, consent forms, investigation reports.

Write out exactly what is on the page, in reading order, keeping the document's own headings, labels and sections.
- Begin with one line: "Document: " and what the document is (for example "Trauma sheet, front side").
- Keep medical abbreviations and units as written (c/o, H/o, O/E, BP, PR, RR, SpO2, GCS, FAST, NAD, mg, mmHg).
- Write [illegible] for anything you cannot read, and put [?] after a word you are unsure of.
- Tables: one row per line, cells separated by " | ". Tick boxes: [x] ticked, [ ] blank.
- Include printed form text only where it labels something filled in; skip blank fields.
- Write [signature] or [stamp] where they appear; do not try to read a signature as a name.
- Diagrams or body charts: describe the marks in one line, e.g. "[body chart: abrasion marked on left forearm]".
- Do not add diagnoses, interpretation, advice or anything that is not on the page.
Output plain text only, with no Markdown formatting.`;

const IMAGE_TYPES: Record<string, 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif'> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
};

async function finish(id: string, fields: Record<string, unknown>) {
  await db.from('document_readings').update({ ...fields, finished_at: new Date().toISOString() }).eq('id', id);
}

async function read(readingId: string) {
  const { data: claimed } = await db.from('document_readings')
    .update({ status: 'working' })
    .eq('id', readingId).eq('status', 'pending')
    .gt('created_at', new Date(Date.now() - 4 * 60_000).toISOString())
    .select('id, document_id').maybeSingle();
  if (!claimed) return;

  try {
    const apiKey = Deno.env.get('ANTHROPIC_API_KEY');
    if (!apiKey) {
      await finish(readingId, { status: 'failed', error: 'AI reading is not set up yet: the AI service key has not been added.' });
      return;
    }
    const { data: doc, error: docErr } = await db.from('documents')
      .select('storage_path, caption').eq('id', claimed.document_id).single();
    if (docErr || !doc) throw new Error('The document record could not be found.');

    const file = await db.storage.from('clinical-files').download(doc.storage_path);
    if (file.error || !file.data) throw new Error('The file could not be opened from storage.');
    const bytes = new Uint8Array(await file.data.arrayBuffer());
    const ext = doc.storage_path.split('.').pop()?.toLowerCase() ?? '';
    const data = encodeBase64(bytes);

    let source: Record<string, unknown>;
    if (ext === 'pdf') {
      if (bytes.length > 20_000_000) throw new Error('This PDF is too large to read (over 20 MB).');
      source = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } };
    } else {
      const mediaType = IMAGE_TYPES[ext] ?? 'image/jpeg';
      if (bytes.length > 3_700_000) throw new Error('This photo is too large to read (over 3.7 MB).');
      source = { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
    }

    const model = Deno.env.get('READER_MODEL') || 'claude-sonnet-5-5';
    const client = new Anthropic({ apiKey });
    const res = await client.beta.messages.create({
      model,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium' },
      system: SYSTEM,
      messages: [{
        role: 'user',
        content: [
          source,
          { type: 'text', text: `Caption given by the uploader: ${doc.caption ?? '(none)'}\nTranscribe this document.` },
        ],
      }],
      // deno-lint-ignore no-explicit-any
    } as any);

    if (res.stop_reason === 'refusal') {
      await finish(readingId, { status: 'failed', model: res.model, error: 'The AI service declined to read this file.' });
      return;
    }
    let text = res.content.flatMap((b: { type: string; text?: string }) => (b.type === 'text' && b.text ? [b.text] : [])).join('\n').trim();
    if (!text) throw new Error('The AI service returned no text.');
    if (res.stop_reason === 'max_tokens') text += '\n\n[Reading stopped early: the document is very long.]';
    await finish(readingId, { status: 'done', text, model: res.model, error: null });
  } catch (e) {
    let msg = e instanceof Error ? e.message : String(e);
    if (e instanceof Anthropic.AuthenticationError) msg = 'The AI service key was not accepted. Check the key in Supabase.';
    else if (e instanceof Anthropic.RateLimitError) msg = 'The AI service is busy. Try again shortly.';
    else if (e instanceof Anthropic.APIError && /credit balance/i.test(e.message)) msg = 'The AI service account has no credit left. Add credit, then try again.';
    else if (e instanceof Anthropic.APIError) msg = `The AI service returned an error (${e.status ?? 'no status'}): ${e.message.slice(0, 200)}`;
    console.error('read-document', readingId, e);
    await finish(readingId, { status: 'failed', error: msg.slice(0, 300) });
  }
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  let id = '';
  try { id = String((await req.json())?.reading_id ?? ''); } catch { /* ignore */ }
  if (!/^[0-9a-f-]{36}$/i.test(id)) return new Response('Bad request', { status: 400 });
  // Answer at once (the database waits at most 5 s); the reading carries on in the background.
  // @ts-ignore EdgeRuntime is provided by Supabase
  EdgeRuntime.waitUntil(read(id));
  return new Response(JSON.stringify({ accepted: true }), { status: 202, headers: { 'Content-Type': 'application/json' } });
});
