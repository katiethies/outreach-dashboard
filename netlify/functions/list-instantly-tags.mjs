// Staff-only: returns a client's live Instantly custom tags, for the
// Angles editor's tag-picker dropdown. Uses that client's own Instantly
// connection (client_integrations) — the same key/env-var resolution the
// rollup functions use (api_key first, api_key_env fallback).
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const INSTANTLY_BASE = "https://api.instantly.ai/api/v2";

async function resolveRequester(clientToken) {
  const rows = await fetch(
    `${SUPABASE_URL}/rest/v1/clients?client_token=eq.${encodeURIComponent(clientToken)}&select=id,is_staff`,
    { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } }
  ).then((r) => r.json());
  return rows[0] || null;
}

async function fetchInstantlyApiKey(clientId) {
  const rows = await fetch(
    `${SUPABASE_URL}/rest/v1/client_integrations?client_id=eq.${clientId}&tool=eq.instantly&enabled=eq.true&select=api_key,api_key_env`,
    { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } }
  ).then((r) => r.json());
  if (!rows.length) return null;
  return rows[0].api_key || (rows[0].api_key_env ? process.env[rows[0].api_key_env] : null);
}

async function fetchAllTags(apiKey) {
  const tags = [];
  let startingAfter = null;
  const limit = 100;
  while (true) {
    const params = new URLSearchParams({ limit });
    if (startingAfter) params.set("starting_after", startingAfter);
    const res = await fetch(`${INSTANTLY_BASE}/custom-tags?${params}`, { headers: { Authorization: `Bearer ${apiKey}` } });
    if (!res.ok) throw new Error(`Instantly /custom-tags ${res.status}: ${await res.text()}`);
    const data = await res.json();
    const items = Array.isArray(data) ? data : (data.items || []);
    for (const t of items) tags.push({ id: t.id, label: t.label });
    startingAfter = data.next_starting_after || null;
    if (!startingAfter || items.length < limit) break;
  }
  return tags;
}

export default async (req) => {
  const url = new URL(req.url);
  const clientId = url.searchParams.get("client_id");
  if (!clientId) return new Response("Missing client_id", { status: 400 });

  const clientToken = req.headers.get("x-client-token");
  if (!clientToken) return new Response("Missing x-client-token", { status: 401 });

  const requester = await resolveRequester(clientToken);
  if (!requester) return new Response("Invalid token", { status: 401 });
  if (!requester.is_staff) return new Response("Forbidden", { status: 403 });

  const apiKey = await fetchInstantlyApiKey(clientId);
  if (!apiKey) {
    // No Instantly connection for this client yet — not an error, just
    // nothing to offer in the dropdown until one exists.
    return new Response(JSON.stringify({ tags: [] }), { headers: { "Content-Type": "application/json" } });
  }

  try {
    const tags = await fetchAllTags(apiKey);
    return new Response(JSON.stringify({ tags }), { headers: { "Content-Type": "application/json" } });
  } catch (err) {
    return new Response(String(err), { status: 502 });
  }
};
