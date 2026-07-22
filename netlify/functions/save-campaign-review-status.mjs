// Sets a campaign_notes row's review_status — same identity model as
// mark-seen.mjs: staff can set status on any campaign, a non-staff client
// can only set status on its own campaigns. Unlike save-campaign-notes.mjs
// (fully staff-only, batches the whole Campaign Log page), this endpoint
// is deliberately narrow: it only ever touches review_status and
// review_status_updated_at, saves immediately on click (not batched with
// the page-level Save Changes bar), and is the one write path a client
// token is allowed to use at all.
//
// Upserts rather than requiring an existing row — a campaign with rollup
// data but no campaign_notes row yet (nobody has written a note on it)
// still needs to accept a review status; the other columns fall back to
// their table defaults on first insert.
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const VALID_STATUSES = new Set(["not_reviewed", "feedback_no_delay", "hold_for_feedback", "approved"]);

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
  const { client_id, campaign_id, review_status } = body;
  if (!client_id || !campaign_id) return new Response("Missing client_id or campaign_id", { status: 400 });
  if (!VALID_STATUSES.has(review_status)) return new Response("Invalid review_status", { status: 400 });

  const requester = await resolveRequester(clientToken);
  if (!requester) return new Response("Invalid token", { status: 401 });
  if (!requester.is_staff && client_id !== requester.id) {
    return new Response("Forbidden", { status: 403 });
  }

  const updated_at = new Date().toISOString();
  const res = await fetch(`${SUPABASE_URL}/rest/v1/campaign_notes?on_conflict=client_id,campaign_id`, {
    method: "POST",
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=representation",
    },
    body: JSON.stringify([{ client_id, campaign_id, review_status, review_status_updated_at: updated_at }]),
  });
  if (!res.ok) return new Response(await res.text(), { status: 500 });

  return new Response(JSON.stringify({ ok: true, review_status_updated_at: updated_at }), { headers: { "Content-Type": "application/json" } });
};
