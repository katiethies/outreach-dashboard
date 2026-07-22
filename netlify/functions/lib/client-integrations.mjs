// Shared helper for every per-tool rollup function (instantly-rollup.mjs,
// outreach-rollup.mjs, opportunity-rollup.mjs, heyreach-rollup.mjs, and any
// future tool) to resolve which clients are connected to that tool and
// with what API key — instead of each one duplicating this query, or (the
// original instantly-rollup.mjs/outreach-rollup.mjs pattern) reading a
// static clients.json file that only ever covered Instantly and never
// picked up a client connected through the portal's Connected Tools panel.
//
// apiKey resolution: client_integrations.api_key (the raw key, entered
// through the portal's Connected Tools UI — see save-client-integration.mjs)
// wins when set; falls back to process.env[api_key_env] for the legacy
// rows wired up before that UI existed, which only ever stored an
// env-var reference, never the key itself.
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

export async function fetchToolClients(tool) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/client_integrations?tool=eq.${tool}&enabled=eq.true&select=api_key,api_key_env,clients(id,name)`,
    { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } }
  );
  if (!res.ok) throw new Error(`Supabase client_integrations fetch failed: ${res.status} ${await res.text()}`);
  const rows = await res.json();
  return rows
    .map((r) => ({
      id: r.clients.id,
      name: r.clients.name,
      apiKey: r.api_key || (r.api_key_env ? process.env[r.api_key_env] : null),
    }))
    // A row with neither a stored key nor a resolvable env var can't be
    // pulled — skip it rather than throw, so one misconfigured client
    // doesn't block every other client's run.
    .filter((c) => c.apiKey);
}

export async function markToolSynced(tool, clientId) {
  await fetch(`${SUPABASE_URL}/rest/v1/client_integrations?client_id=eq.${clientId}&tool=eq.${tool}`, {
    method: "PATCH",
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ last_synced_at: new Date().toISOString() }),
  });
}

// Runs `fn` over `items` with at most `concurrency` in flight at once —
// added 2026-07-15 after opportunity-rollup.mjs and heyreach-rollup.mjs
// were found timing out (502 past ~40s) at just 2 clients, both from
// fully-sequential per-campaign/per-thread API loops. Plain Promise.all
// would remove the bottleneck but fire every request at once with no
// cap; neither Instantly's nor HeyReach's per-workspace rate limit is
// worth risking a burst against for a scheduled background job.
export async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}
