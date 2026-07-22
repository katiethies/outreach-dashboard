// Staff-triggered "Refresh now" for the Campaigns tab — the replacement
// for the removed manual "+ Add Campaign" flow (see PENDING.md,
// 2026-07-15). A campaign just created in Instantly/HeyReach normally
// doesn't show up until the next scheduled sync (twice daily for
// Instantly, once for HeyReach); this lets staff pull it in immediately
// for one client instead of waiting.
//
// Called cross-site from Internal Client Portal's Campaigns tab (that
// site has no rollup logic of its own — this one does) via this site's
// absolute URL, same pattern as the Make callbacks in
// save-review-email-thread.mjs. Reuses processClient() from
// outreach-rollup.mjs (cold email -> client_outreach_rollups) and
// heyreach-rollup.mjs (LinkedIn -> client_linkedin_rollups) directly, so
// there's exactly one place this logic lives, whether it's the cron
// handler or this on-demand path calling it.
//
// Not Instantly's daily_rollups (that's instantly-rollup.mjs, feeds
// Dashboard, not Campaigns) or Aimfox/Plusvibe (no rollup pipeline exists
// for either yet).
import { fetchToolClients } from "./lib/client-integrations.mjs";
import { processClient as processInstantlyCampaigns } from "./outreach-rollup.mjs";
import { processClient as processHeyReachCampaigns } from "./heyreach-rollup.mjs";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

// Staff can't spam this into a rate limit — one real refresh per
// client+tool per this many minutes, checked against
// client_integrations.last_synced_at (the same column the cron jobs
// stamp, so a scheduled sync also counts against the cooldown).
const COOLDOWN_MINUTES = 2;

async function resolveRequester(clientToken) {
  const rows = await fetch(
    `${SUPABASE_URL}/rest/v1/clients?client_token=eq.${encodeURIComponent(clientToken)}&select=id,is_staff`,
    { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } }
  ).then((r) => r.json());
  return rows[0] || null;
}

function minutesSince(iso) {
  if (!iso) return Infinity;
  return (Date.now() - new Date(iso).getTime()) / 60000;
}

// { tool, processFn } pairs, in Campaigns-tab display order.
const TOOLS = [
  { tool: "instantly", label: "Cold Email", processFn: processInstantlyCampaigns },
  { tool: "heyreach", label: "LinkedIn", processFn: processHeyReachCampaigns },
];

// Called from the browser on a different Netlify site (echo-internal-
// dashboard), so this needs real CORS headers, not just server-to-server
// tolerance — the first browser-side cross-site call in this codebase
// (everything else cross-site so far has been server-to-server, e.g. the
// Make callbacks, which don't hit browser CORS at all). Wide-open origin
// is fine here: auth is an explicit header token, not a cookie, so there's
// no ambient-credential risk from allowing any origin to call it.
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, x-client-token",
};

export default async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: CORS_HEADERS });
  }

  const clientToken = req.headers.get("x-client-token");
  if (!clientToken) return new Response("Missing x-client-token", { status: 401, headers: CORS_HEADERS });

  let body;
  try {
    body = await req.json();
  } catch {
    return new Response("Invalid JSON body", { status: 400, headers: CORS_HEADERS });
  }
  const { client_id } = body;
  if (!client_id) return new Response("Missing client_id", { status: 400, headers: CORS_HEADERS });

  const requester = await resolveRequester(clientToken);
  if (!requester || !requester.is_staff) return new Response("Forbidden", { status: 403, headers: CORS_HEADERS });

  const results = [];
  for (const { tool, label, processFn } of TOOLS) {
    const clients = await fetchToolClients(tool);
    const clientConfig = clients.find((c) => c.id === client_id);
    if (!clientConfig) {
      results.push({ tool, label, skipped: "not_connected" });
      continue;
    }

    const integrationRows = await fetch(
      `${SUPABASE_URL}/rest/v1/client_integrations?client_id=eq.${client_id}&tool=eq.${tool}&select=last_synced_at`,
      { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } }
    ).then((r) => r.json());
    const lastSyncedAt = integrationRows[0]?.last_synced_at;
    if (minutesSince(lastSyncedAt) < COOLDOWN_MINUTES) {
      results.push({ tool, label, skipped: "cooldown", last_synced_at: lastSyncedAt });
      continue;
    }

    try {
      const rowsWritten = await processFn(clientConfig);
      results.push({ tool, label, rows_written: rowsWritten });
    } catch (err) {
      console.error(`Refresh failed for ${clientConfig.name} / ${tool}:`, err);
      results.push({ tool, label, error: String(err) });
    }
  }

  const ok = results.every((r) => !r.error);
  return new Response(JSON.stringify({ ok, results }), {
    status: ok ? 200 : 500,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
};
