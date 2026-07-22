// Staff-only write endpoint for the Dashboard's Angles editor — replaces a
// client's full angle set in one call (delete then bulk insert) rather
// than diffing individual rows, since this is a low-frequency admin
// action edited as a whole table, not a single field. Same staff-only
// pattern as save-market-definitions.mjs / save-client-integration.mjs.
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
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });

  const clientToken = req.headers.get("x-client-token");
  if (!clientToken) return new Response("Missing x-client-token", { status: 401 });

  let body;
  try {
    body = await req.json();
  } catch {
    return new Response("Invalid JSON body", { status: 400 });
  }
  const { client_id, angles } = body;
  if (!client_id || !Array.isArray(angles)) return new Response("Missing client_id or angles", { status: 400 });

  for (const a of angles) {
    if (!a.name || !a.name.trim()) return new Response("Every angle needs a name", { status: 400 });
    if (!a.code || !a.code.trim()) return new Response("Every angle needs a code", { status: 400 });
  }
  const codes = angles.map((a) => a.code.trim().toUpperCase());
  if (new Set(codes).size !== codes.length) return new Response("Angle codes must be unique", { status: 400 });

  const requester = await resolveRequester(clientToken);
  if (!requester) return new Response("Invalid token", { status: 401 });
  if (!requester.is_staff) return new Response("Forbidden", { status: 403 });

  const del = await fetch(`${SUPABASE_URL}/rest/v1/client_angles?client_id=eq.${client_id}`, {
    method: "DELETE",
    headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, Prefer: "return=minimal" },
  });
  if (!del.ok) return new Response(await del.text(), { status: 500 });

  if (angles.length === 0) {
    return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
  }

  const rows = angles.map((a, i) => ({
    client_id,
    name: a.name.trim(),
    code: a.code.trim().toUpperCase(),
    instantly_tag_label: a.instantly_tag_label ? a.instantly_tag_label.trim() : null,
    sort_order: i,
  }));

  const ins = await fetch(`${SUPABASE_URL}/rest/v1/client_angles`, {
    method: "POST",
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    body: JSON.stringify(rows),
  });
  if (!ins.ok) return new Response(await ins.text(), { status: 500 });

  return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
};
