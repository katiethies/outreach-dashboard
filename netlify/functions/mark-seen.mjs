// Sets a mi_events row's `seen` flag (true = "Handled"/"Needs Follow-up",
// false = "Needs Reply"). The browser only has read access to Supabase (RLS
// + the publishable anon key) — this endpoint is the one place a write
// happens, gated by the same x-client-token identity model the rest of this
// shared backend uses: staff can mark any row, a non-staff client can only
// mark its own rows.
//
// Also stamps `handled_at` when seen -> true, clears it when seen -> false —
// exists so a manual "Handled" click can reset the 48h follow-up clock even
// when the underlying Instantly reply is old, since that reply's own
// timestamp can't be changed after the fact.
//
// `ever_replied` is separate and one-way: set true when seen -> true, but
// never cleared when seen -> false. It's what the frontend's undo button
// label ("Needs Reply" vs "Needs Follow-up") is based on — once a thread
// has been replied to/handled even once, that label switches permanently,
// regardless of whether it later gets manually reset back to unhandled.
//
// `follow_up_count` increments by 1 every time seen -> true (each
// "Handled" click, whether it's the first reply or a later follow-up
// nudge) — the frontend's needsFollowup() stops re-flagging once this
// hits 5 (one reply + four follow-ups), regardless of elapsed time. Not
// decremented on a "Needs Reply" undo click — an undo doesn't un-send a
// message that already went out.
//
// Note: opportunity-rollup.mjs's daily pull only ever moves seen (and
// ever_replied) false -> true automatically (once a real reply exists, it
// never regresses) — so a manual "Needs Reply" click on a thread that
// already has a real Instantly reply will get flipped back to true on the
// next daily run. It only stays "needs reply" permanently for threads
// without a real reply yet.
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
  const { id, seen } = body;
  if (!id) return new Response("Missing id", { status: 400 });
  if (typeof seen !== "boolean") return new Response("Missing or invalid seen (must be boolean)", { status: 400 });

  const requester = await resolveRequester(clientToken);
  if (!requester) return new Response("Invalid token", { status: 401 });

  const existingRows = await fetch(`${SUPABASE_URL}/rest/v1/mi_events?id=eq.${id}&select=client_id,follow_up_count`, {
    headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` },
  }).then((r) => r.json());
  if (!existingRows.length) return new Response("Not found", { status: 404 });

  if (!requester.is_staff && existingRows[0].client_id !== requester.id) {
    return new Response("Forbidden", { status: 403 });
  }

  const handledAt = seen ? new Date().toISOString() : null;
  const patch = { seen, handled_at: handledAt };
  if (seen) {
    patch.ever_replied = true; // one-way — omitted (not cleared) when seen -> false
    patch.follow_up_count = (existingRows[0].follow_up_count || 0) + 1;
  }

  const res = await fetch(`${SUPABASE_URL}/rest/v1/mi_events?id=eq.${id}`, {
    method: "PATCH",
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    body: JSON.stringify(patch),
  });
  if (!res.ok) return new Response(await res.text(), { status: 500 });

  return new Response(JSON.stringify({
    ok: true,
    handled_at: handledAt,
    ever_replied: seen ? true : undefined,
    follow_up_count: seen ? patch.follow_up_count : undefined,
  }), { headers: { "Content-Type": "application/json" } });
};
