// HeyReach -> Master Inbox, by polling the API with the client's own key.
//
// This is the LinkedIn counterpart to opportunity-rollup.mjs (Instantly), and
// it deliberately needs no webhook: everything comes from
// inbox/GetConversationsV2, authenticated with the same API key the client
// already pasted into the dashboard's Connected Tools panel. Connect a key and
// Master Inbox populates on the next run — no per-client webhook registration,
// no shared secret, nothing to provision by hand. That matters because this
// codebase gets handed to clients as a self-hosted template; a setup step that
// needs a human in a vendor's UI doesn't survive that.
//
// GetConversationsV2 returns the FULL message thread inline (verified: across
// a live account, totalMessages always equalled messages.length, max 6), so
// reply timing can be computed without a second call per conversation.
//
// Shape, confirmed against the live API rather than documentation:
//   { totalCount, items: [ {
//       id, read, lastMessageAt, lastMessageText, lastMessageSender,
//       totalMessages, linkedInAccountId,
//       correspondentProfile: { linkedin_id, profileUrl, firstName, lastName,
//                               headline, position, companyName, location },
//       messages: [ { createdAt, body, subject, isInMail, sender } ]
//   } ] }
// sender is "ME" (us) or "CORRESPONDENT" (the prospect).
import { fetchToolClients, markToolSynced, mapWithConcurrency } from "./lib/client-integrations.mjs";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const API_BASE = "https://api.heyreach.io/api/public";
const PAGE_SIZE = 100;
// Safety stop so a runaway/paging bug can't spin forever inside a function
// that has a hard timeout. 100 pages = 10k conversations.
const MAX_PAGES = 100;

const ME = "ME";

// Master Inbox is a POSITIVE-INTEREST inbox, not every reply — the same
// contract opportunity-rollup.mjs honours for Instantly, where only
// i_status > 0 (interested / meeting booked / completed / won) becomes an
// mi_events row and neutral or negative replies are dropped.
//
// HeyReach's equivalent is its lead tagging. It auto-tags each replied
// conversation on `correspondentProfile.autoTags` — observed vocabulary on a
// live account: "Interested", "Generic", "Not interested". Only "Interested"
// is positive; "Generic" is HeyReach's neutral bucket and maps to Instantly's
// excluded status 0. Manual tags live alongside on `.tags` and count too, so a
// human overriding HeyReach's guess is respected.
//
// "Positive" is included because HeyReach's own webhook event list names a
// "Lead Auto Tagged Positive" category, which may be what some accounts emit
// instead of "Interested". Harmless if unused.
//
// MATCHING IS EXACT, NOT SUBSTRING — "not interested" contains "interested",
// so a substring test would admit precisely the replies this filter exists to
// exclude. Override with HEYREACH_POSITIVE_TAGS (comma-separated) if an
// account uses a custom tag for qualified replies.
const POSITIVE_TAGS = new Set(
  (process.env.HEYREACH_POSITIVE_TAGS || "interested,positive")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);

// Returns the matching positive tag (auto or manual), or null. The tag carries
// campaignId/campaignName, which is the only campaign attribution available on
// a conversation — GetConversationsV2 itself has no campaign field.
function positiveTag(profile) {
  const all = [...(profile?.autoTags || []), ...(profile?.tags || [])];
  for (const t of all) {
    const name = (typeof t === "string" ? t : t?.name || "").trim().toLowerCase();
    if (POSITIVE_TAGS.has(name)) return typeof t === "string" ? { name: t } : t;
  }
  return null;
}

async function heyreachPost(apiKey, path, body) {
  const res = await fetch(`${API_BASE}/${path}`, {
    method: "POST",
    headers: { "X-API-KEY": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HeyReach ${path} ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

async function fetchAllConversations(apiKey) {
  const out = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await heyreachPost(apiKey, "inbox/GetConversationsV2", {
      limit: PAGE_SIZE,
      offset: page * PAGE_SIZE,
    });
    const items = data.items || [];
    out.push(...items);
    if (items.length < PAGE_SIZE) break;
  }
  return out;
}

// Everything the inbox needs about one thread's reply state, derived purely
// from the message sequence. Mirrors the Instantly semantics in
// opportunity-rollup.mjs so both tools drive the same UI states:
//   seen=false                      -> "Needs Reply"
//   seen=true + stale last_reply_at  -> "Needs Follow-up" (frontend decides)
//   seen=true                        -> "Handled"
function analyzeThread(conv) {
  const msgs = [...(conv.messages || [])].sort(
    (a, b) => new Date(a.createdAt) - new Date(b.createdAt)
  );
  const inbound = msgs.filter((m) => m.sender !== ME);
  if (!inbound.length) return null; // pure outbound — not an inbox item

  const lastInbound = inbound[inbound.length - 1];
  const lastInboundAt = new Date(lastInbound.createdAt);

  // Answered only if WE sent something after their most recent message. A reply
  // that predates their latest one doesn't count — that's exactly the case the
  // old webhook-less build got wrong, leaving threads stuck on "Needs Reply".
  const ourReplyAfter = msgs.find(
    (m) => m.sender === ME && new Date(m.createdAt) > lastInboundAt
  );

  // First-response time: their FIRST message to our next one. Anchored to the
  // first exchange so later back-and-forth can't inflate it — same rule as
  // computeFirstResponseSeconds() on the Instantly side.
  const firstInboundAt = new Date(inbound[0].createdAt);
  const firstOurReply = msgs.find(
    (m) => m.sender === ME && new Date(m.createdAt) > firstInboundAt
  );
  const firstResponseSeconds = firstOurReply
    ? Math.max(0, Math.round((new Date(firstOurReply.createdAt) - firstInboundAt) / 1000))
    : null;

  return {
    lastInboundAt: lastInboundAt.toISOString(),
    lastInboundText: lastInbound.body || null,
    isInMail: !!lastInbound.isInMail,
    seen: !!ourReplyAfter,
    everReplied: msgs.some((m) => m.sender === ME && new Date(m.createdAt) > firstInboundAt),
    handledAt: ourReplyAfter ? new Date(ourReplyAfter.createdAt).toISOString() : null,
    firstResponseSeconds,
  };
}

function toEventRow(clientId, conv, t, tag) {
  const p = conv.correspondentProfile || {};
  const first = p.firstName || null;
  const last = p.lastName || null;
  return {
    client_id: clientId,
    // Keyed on the conversation, not on a message: one inbox row per thread,
    // updated in place as the thread develops.
    source_id: `heyreach:conv:${conv.id}`,
    // Must contain "reply" — that's what the Master Inbox filter in
    // index.html matches on to admit a row.
    event_type: t.isInMail ? "heyreach_inmail_reply" : "heyreach_message_reply",
    source_tool: "heyreach",
    date: t.lastInboundAt,
    channel: "linkedin",
    linkedin: true,
    seen: t.seen,
    ever_replied: t.everReplied,
    handled_at: t.handledAt,
    name: [first, last].filter(Boolean).join(" ") || null,
    first_name: first,
    last_name: last,
    job_title: p.headline || p.position || null,
    source_company_name: p.companyName || null,
    prospect_id: p.profileUrl || (p.linkedin_id ? String(p.linkedin_id) : null),
    thread_url: p.profileUrl || null,
    message_text: t.lastInboundText,
    // Mirrors the Instantly path, which labels each row with its interest
    // status — here it's the HeyReach tag that qualified the reply.
    label_names: [tag?.name || "Interested"],
    // The tag is the only campaign attribution available; the conversation
    // object has no campaign field of its own.
    list_name: tag?.campaignName || null,
    custom_fields: {
      last_reply_at: t.lastInboundAt,
      first_response_seconds: t.firstResponseSeconds,
      // renderInbox() reads the Campaign column from custom_fields.campaign_name
      // specifically — NOT from the list_name column, which it ignores. Writing
      // only list_name leaves the cell showing a dash.
      campaign_name: tag?.campaignName || null,
      heyreach_conversation_id: conv.id,
      heyreach_tag: tag?.name || null,
      heyreach_campaign_id: tag?.campaignId ?? null,
      linkedin_account_id: conv.linkedInAccountId ?? null,
      total_messages: conv.totalMessages ?? null,
    },
  };
}

async function upsertEvents(rows) {
  for (let i = 0; i < rows.length; i += 200) {
    const batch = rows.slice(i, i + 200);
    const res = await fetch(`${SUPABASE_URL}/rest/v1/mi_events?on_conflict=source_id`, {
      method: "POST",
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal",
      },
      body: JSON.stringify(batch),
    });
    if (!res.ok) throw new Error(`Supabase upsert ${res.status}: ${await res.text()}`);
  }
}

// A lead can be re-tagged after the fact — HeyReach's auto-tag corrected by
// hand, or a prospect who said "not now" moved to "Interested" later. Without
// this, a row written when the tag was positive would sit in the inbox forever
// even after it stopped qualifying. Same contract as
// deleteStaleOpportunities() on the Instantly side.
//
// Safe to diff against the whole set because fetchAllConversations() pages
// through the entire inbox every run — this is a full snapshot, not a window,
// so "absent from today's positive set" genuinely means "no longer positive"
// rather than "outside the date range".
async function deleteStalePositives(clientId, currentSourceIds) {
  const existing = await fetch(
    `${SUPABASE_URL}/rest/v1/mi_events?client_id=eq.${clientId}&source_tool=eq.heyreach&select=id,source_id`,
    { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } }
  ).then((r) => r.json());

  const stale = existing.filter((r) => !currentSourceIds.has(r.source_id)).map((r) => r.id);
  if (!stale.length) return 0;

  for (let i = 0; i < stale.length; i += 200) {
    const batch = stale.slice(i, i + 200);
    const res = await fetch(`${SUPABASE_URL}/rest/v1/mi_events?id=in.(${batch.join(",")})`, {
      method: "DELETE",
      headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` },
    });
    if (!res.ok) throw new Error(`Supabase delete ${res.status}: ${await res.text()}`);
  }
  return stale.length;
}

// follow_up_count is deliberately NOT written here. It counts nudges a human
// sent and is owned by mark-seen.mjs; re-upserting it from the API would reset
// the follow-up cadence on every sync.
export async function processClient(clientConfig) {
  const { id: clientId, name, apiKey } = clientConfig;
  if (!apiKey) return { client: name, skipped: "no_api_key" };

  const conversations = await fetchAllConversations(apiKey);
  const rows = [];
  let replied = 0;
  for (const conv of conversations) {
    const t = analyzeThread(conv);
    if (!t) continue; // no inbound message — not a reply at all
    replied++;
    const tag = positiveTag(conv.correspondentProfile);
    if (!tag) continue; // replied, but not qualified as positive interest
    rows.push(toEventRow(clientId, conv, t, tag));
  }
  if (rows.length) await upsertEvents(rows);
  const removed = await deleteStalePositives(clientId, new Set(rows.map((r) => r.source_id)));
  await markToolSynced("heyreach", clientId);
  return {
    client: name,
    conversations: conversations.length,
    replied,
    positive: rows.length,
    removedStale: removed,
  };
}

export default async () => {
  const clients = await fetchToolClients("heyreach");
  const results = await mapWithConcurrency(clients, 4, async (c) => {
    try {
      return await processClient(c);
    } catch (err) {
      console.error(`heyreach-inbox-rollup failed for ${c.name}:`, err);
      return { client: c.name, error: String(err) };
    }
  });
  return new Response(JSON.stringify({ ok: true, results }), {
    headers: { "Content-Type": "application/json" },
  });
};

export const config = {
  // Offset from heyreach-rollup (15 6) so the two don't hammer the same API
  // key at once, and matches the daily cadence of the other inbox pull.
  schedule: "30 6 * * *",
};
