// Staff-only write endpoint for the Campaigns tab's Campaign Log — same
// pattern as save-market-definitions.mjs: the browser only has read access
// via RLS, staff edits go through this service-role endpoint instead.
// Clients can read rows toggled visible_to_client (RLS) but can never
// write, staff or not — this function rejects any non-staff token outright.
//
// Saves the whole page at once: the frontend batches every dirty campaign
// log card (including newly-added ones for campaigns that don't have
// client_outreach_rollups rows yet, e.g. drafts) into one upsert per Save
// Changes click, keyed on (client_id, campaign_id).
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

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
  const { rows } = body;
  if (!Array.isArray(rows) || !rows.length) return new Response("Missing rows", { status: 400 });

  const requester = await resolveRequester(clientToken);
  if (!requester) return new Response("Invalid token", { status: 401 });
  if (!requester.is_staff) return new Response("Forbidden", { status: 403 });

  if (rows.some((r) => !r.client_id || !r.campaign_id)) {
    return new Response("Every row needs client_id and campaign_id", { status: 400 });
  }

  const patch = rows.map((r) => {
    return {
      client_id: r.client_id,
      campaign_id: r.campaign_id,
      campaign_name: r.campaign_name ?? "",
      channel: r.channel === "linkedin" ? "linkedin" : "cold_email",
      tag: r.tag || null,
      status: r.status ?? null,
      notes: r.notes ?? "",
      campaign_copy_url: r.campaign_copy_url ?? "",
      lead_list_url: r.lead_list_url ?? "",
      intended_launch_date: r.intended_launch_date || null,
      visible_to_client: !!r.visible_to_client,
      is_draft: !!r.is_draft,
      updated_at: new Date().toISOString(),
    };
  });

  const res = await fetch(`${SUPABASE_URL}/rest/v1/campaign_notes?on_conflict=client_id,campaign_id`, {
    method: "POST",
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=minimal",
    },
    body: JSON.stringify(patch),
  });
  if (!res.ok) return new Response(await res.text(), { status: 500 });

  return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
};
