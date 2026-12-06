// Surgery Unit OS · read-document — RETIRED Dec 6 2026 at the Unit Chief's request (Read this photo removed).
// The full version is in git history (PR #31). It answers 410 and sends nothing anywhere.
Deno.serve(() => new Response(JSON.stringify({ error: 'retired' }), { status: 410, headers: { 'Content-Type': 'application/json' } }));
