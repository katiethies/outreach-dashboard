// Returns this Netlify site's identity token from a server-side env var, so
// the exact same index.html can be deployed unmodified to every site (staff
// tool, each client's dashboard) — a site's identity becomes a CLIENT_TOKEN
// env var set in Netlify, not a hardcoded constant baked into the shipped
// HTML/JS, so separate deployments can never drift apart.
//
// Also self-registers this site's own URL into clients.dashboard_url on
// every load — a manually-typed-in dashboard
// URL field didn't make sense when the site the client is standing on
// already knows its own address. Uses Netlify's built-in URL env var
// (the site's stable primary URL, not req's host) specifically so a
// verification/draft-deploy subdomain never overwrites the real one, and
// so this stays correct automatically if a custom domain is ever added.
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const CLIENT_TOKEN = process.env.CLIENT_TOKEN || "";
const SITE_URL = process.env.URL || "";

// `netlify dev` sets URL to the local server (http://localhost:8888), so
// without this guard simply running the dashboard locally would self-register
// localhost as a client's real dashboard_url — which then gets emailed out in
// campaign-review links (see save-campaign-review-status.mjs). Confirmed live
// once (2026-07-16): a local run overwrote the staff row's dashboard_url.
// Only ever self-register a real public URL.
const IS_LOCAL_URL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|$|\/)/i.test(SITE_URL);

export default async () => {
  if (CLIENT_TOKEN && SITE_URL && !IS_LOCAL_URL && SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY) {
    try {
      await fetch(`${SUPABASE_URL}/rest/v1/clients?client_token=eq.${encodeURIComponent(CLIENT_TOKEN)}`, {
        method: "PATCH",
        headers: {
          apikey: SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
        body: JSON.stringify({ dashboard_url: SITE_URL }),
      });
    } catch (err) {
      console.error("Failed to self-register dashboard_url:", err);
    }
  }

  return new Response(JSON.stringify({ token: CLIENT_TOKEN }), {
    headers: { "Content-Type": "application/json" },
  });
};
