// Staff-only write endpoint for the Dashboard tab's "Connected Tools"
// panel — same staff-only pattern as save-market-definitions.mjs.
// Connecting a client to a sending tool and entering its API key is never
// something a client does themselves.
//
// The API key is stored directly on client_integrations.api_key so this
// panel can be a real paste-and-save UI rather than requiring a redeploy
// to set an env var. RLS gates the row to the client's own token or staff,
// and no frontend code outside this function and the staff-only panel
// itself may request this column — the "Pulled from X" subtitle query must
// keep selecting only tool/last_synced_at/enabled.
import { fetchToolClients } from "./lib/client-integrations.mjs";
import { processClient as processInstantlyDashboard } from "./instantly-rollup.mjs";
import { processClient as processInstantlyCampaigns } from "./outreach-rollup.mjs";
import { processClient as processHeyReachCampaigns } from "./heyreach-rollup.mjs";
import { processClient as processHeyReachInbox } from "./heyreach-inbox-rollup.mjs";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const VALID_TOOLS = ["instantly", "plusvibe", "aimfox", "heyreach", "underfive"];

// tool -> the rollup processors to run immediately on a fresh connect.
// Without this, a newly-connected tool sits idle until the next scheduled
// run, and "last poll: never" looks like the save failed when it didn't.
//
// Deliberately excludes opportunity-rollup (Master Inbox): that pipeline
// scans an unbounded history and can run past the function timeout, so
// auto-firing it on every connect would make onboarding flaky. The
// scheduled run still covers it.
//
// Each processor calls markToolSynced() internally, so last_synced_at (and
// the cooldown other callers check) updates correctly whichever path ran.
const PROCESSORS = {
  instantly: [processInstantlyDashboard, processInstantlyCampaigns],
  // HeyReach fills three tabs, so connecting a key runs all three or the
  // dashboard looks half-broken. The inbox pull is fast (~2s), unlike
  // Instantly's opportunity-rollup which is excluded above for that reason.
  heyreach: [processHeyReachCampaigns, processHeyReachInbox],
};

// Awaited deliberately, even though it adds latency: Netlify tears the
// container down as soon as the handler returns, so fire-and-forget work
// here gets killed mid-flight. Bounded to the fast pipelines above.
async function triggerSync(clientId, tool) {
  const processors = PROCESSORS[tool];
  if (!processors) return; // no rollup pipeline for this tool yet — not an error
  try {
    const clients = await fetchToolClients(tool);
    const clientConfig = clients.find((c) => c.id === clientId);
    if (!clientConfig) return; // not enabled, or key missing by the time this ran
    const results = await Promise.allSettled(processors.map((fn) => fn(clientConfig)));
    const errors = results.filter((r) => r.status === "rejected").map((r) => String(r.reason));
    if (errors.length) console.error(`Sync errors for ${tool}:`, errors);
  } catch (err) {
    // A failed sync here shouldn't fail the connect action itself — the
    // scheduled run is still the fallback.
    console.error(`Sync trigger failed for ${tool}:`, err);
  }
}

async function resolveRequester(clientToken) {
  const rows = await fetch(
    `${SUPABASE_URL}/rest/v1/clients?client_token=eq.${encodeURIComponent(clientToken)}&select=id,is_staff`,
    { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } }
  ).then((r) => r.json());
  return rows[0] || null;
}

export default async (req) => {
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const clientToken = req.headers.get("x-client-token");
  if (!clientToken) return new Response("Missing x-client-token", { status: 401 });

  let body;
  try {
    body = await req.json();
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }
  const { client_id, action, tool, api_key } = body;
  if (!client_id || !["connect", "disconnect"].includes(action)) {
    return new Response("Missing client_id or invalid action", { status: 400 });
  }
  if (!VALID_TOOLS.includes(tool)) {
    return new Response(`Unknown tool "${tool}" — must be one of: ${VALID_TOOLS.join(", ")}`, { status: 400 });
  }

  const requester = await resolveRequester(clientToken);
  if (!requester) return new Response("Invalid token", { status: 401 });
  if (!requester.is_staff) return new Response("Forbidden", { status: 403 });

  if (action === "disconnect") {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/client_integrations?client_id=eq.${client_id}&tool=eq.${tool}`, {
      method: "PATCH",
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify({ enabled: false }),
    });
    if (!res.ok) return new Response(await res.text(), { status: 500 });
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  // action === "connect"
  if (!api_key || !api_key.trim()) return new Response("Missing api_key", { status: 400 });

  const res = await fetch(`${SUPABASE_URL}/rest/v1/client_integrations?on_conflict=client_id,tool`, {
    method: "POST",
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=minimal",
    },
    body: JSON.stringify({ client_id, tool, enabled: true, api_key: api_key.trim() }),
  });
  if (!res.ok) return new Response(await res.text(), { status: 500 });

  await triggerSync(client_id, tool);

  return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
};
