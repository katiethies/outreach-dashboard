// Pulls Instantly's own "opportunity" leads (positive interest-status
// replies) into mi_events, per client with an enabled Instantly connection
// in client_integrations. This reads directly from Instantly's Unibox
// (/emails), since Instantly tracks interest status per reply itself and
// that data doesn't depend on any other tool being connected for a client.
import { fetchToolClients, markToolSynced, mapWithConcurrency } from "./lib/client-integrations.mjs";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const INSTANTLY_BASE = "https://api.instantly.ai/api/v2";

// Instantly's interest-status scale (the same one it aggregates into the
// "opportunities" / "unique_opportunities" counts in campaign analytics):
// 1 interested, 2 meeting booked, 3 meeting completed, 4 won. Zero and
// negative values (out of office, not interested, wrong person, lost,
// no show) are excluded — only positive-interest replies are opportunities.
const I_STATUS_LABEL = { 1: "Interested", 2: "Meeting Booked", 3: "Meeting Completed", 4: "Won" };
function isOpportunity(iStatus) {
  return typeof iStatus === "number" && iStatus > 0;
}

// Inbox-provider tags — not campaign strategy, never shown.
const EXCLUDED_TAG_NAMES = new Set(["maildoso", "zapmail", "outengine"]);

function chunk(array, size) {
  const chunks = [];
  for (let i = 0; i < array.length; i += size) chunks.push(array.slice(i, i + size));
  return chunks;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Instantly's real v2 limit is 100 req/sec / 6,000 req/min per workspace
// (https://developer.instantly.ai/getting-started/rate-limit) — generous
// enough that 429s shouldn't happen in normal operation. Retry with backoff
// anyway as a safety net, not the primary defense.
async function instantlyGet(apiKey, endpoint, params = {}, attempt = 0) {
  const url = new URL(`${INSTANTLY_BASE}${endpoint}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${apiKey}` } });
  if (res.status === 429 && attempt < 5) {
    const retryAfter = Number(res.headers.get("retry-after"));
    const waitMs = retryAfter > 0 ? retryAfter * 1000 : 4000 * (attempt + 1);
    await sleep(waitMs);
    return instantlyGet(apiKey, endpoint, params, attempt + 1);
  }
  if (!res.ok) throw new Error(`Instantly ${endpoint} ${res.status}: ${await res.text()}`);
  return res.json();
}

// Instantly's reply body includes the full quoted thread history below the
// new message. Cut at whichever header pattern occurs first, keeping only
// the new reply text (and any real signature block above the header).
// Patterns cover only the specific header formats actually observed in
// real data (English, Swedish, Italian, Spanish) — not open-ended
// multi-language support. Note: `\b` word-boundary doesn't recognize
// accented characters (e.g. "Ä") as word chars in JS regex, so the
// non-English patterns below deliberately omit `\b` next to accented
// words — using it there silently breaks the match.
function stripQuotedReply(text) {
  if (!text) return text;
  const patterns = [
    // English, Gmail-style: "On <date> at <time>, <name> wrote:" — both
    // Month-Day-Year and Day-Month-Year date orders; name before "wrote:"
    // may be blank.
    /\bOn\s+(?:[A-Z][a-z]{2,8}\.?,\s*)?(?:[A-Z][a-z]{2,8}\.?\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+[A-Z][a-z]{2,8}\.?\s+\d{4})[\s\S]*?wrote:/,
    // English, Outlook-style: "From: ... Sent|Date: ... To: ... Subject:"
    /(?:_{5,}\s*)?\bFrom:\s[\s\S]*?\b(?:Sent|Date):\s[\s\S]*?\bTo:\s[\s\S]*?\bSubject:/,
    // English, generic Outlook divider
    /-{2,}\s*Original Message\s*-{2,}/i,
    // Swedish, Outlook-style: "Från: ... Datum: ... Till: ... Ämne:"
    /Från:\s[\s\S]*?Datum:\s[\s\S]*?Till:\s[\s\S]*?Ämne:/,
    // Swedish, Gmail-style: "Den <date> <time> skrev ... följande:"
    /Den\s+\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}\s+skrev[\s\S]*?följande:/,
    // Italian, Gmail-style: "Il giorno ... ha scritto:"
    /Il giorno\s[\s\S]*?ha scritto:/i,
    // Spanish, Gmail-style: "El ... <year> ... escribió:"
    /\bEl\s[\s\S]*?\d{4}[\s\S]*?escribió:/i,
  ];
  let cutIndex = text.length;
  for (const re of patterns) {
    const match = text.match(re);
    if (match && match.index < cutIndex) cutIndex = match.index;
  }
  let result = text.slice(0, cutIndex);
  // A lone ">" or a dash/underscore divider line sometimes sits directly
  // above the header (client-specific quote-nesting artifacts) — strip any
  // such trailing marker-only lines left behind after the cut.
  result = result.replace(/(?:\n\s*[>\-_]+\s*)+$/, "");
  return result.trim();
}

// Previously 600ms (tuned against a stale "20 req/min" assumption in this
// file's comments) — the real limit is 100 req/sec per workspace, so that
// was throttling ~15x more than needed and adding real minutes to accounts
// with a lot of history to paginate through. Small buffer, not a rate-limit
// defense (429 retry-with-backoff in instantlyGet handles that).
const REQUEST_PACING_MS = 50;

async function fetchOpportunityEmails(apiKey) {
  const opportunities = [];
  let startingAfter = null;
  const limit = 100;
  while (true) {
    const params = { email_type: "received", limit };
    if (startingAfter) params.starting_after = startingAfter;
    const data = await instantlyGet(apiKey, "/emails", params);
    const items = data.items || [];
    for (const email of items) {
      if (isOpportunity(email.i_status)) opportunities.push(email);
    }
    startingAfter = data.next_starting_after || null;
    if (!startingAfter || items.length < limit) break;
    await sleep(REQUEST_PACING_MS);
  }
  return opportunities;
}

// Previously one unbounded account-wide "sent" pull with no date or scope
// limit at all — the dominant cost in this file, and one that only grows
// as an account's history accumulates (confirmed: this function alone
// produced a 502 past ~40s at just 2 clients on 2026-07-15, well before
// any client-count scaling). Only sent emails on campaigns that actually
// have a *current* opportunity can ever be needed by
// computeFirstResponseSeconds/computeReplyStatusPerMessage (both index by
// thread_id, and every thread belongs to one campaign) — so this now
// scopes per campaign, using Instantly's own campaign_id filter, instead
// of pulling the whole account's sent history to find that same subset.
async function fetchSentEmailsForCampaign(apiKey, campaignId) {
  const sent = [];
  let startingAfter = null;
  const limit = 100;
  while (true) {
    const params = { email_type: "sent", campaign_id: campaignId, limit };
    if (startingAfter) params.starting_after = startingAfter;
    const data = await instantlyGet(apiKey, "/emails", params);
    const items = data.items || [];
    sent.push(...items);
    startingAfter = data.next_starting_after || null;
    if (!startingAfter || items.length < limit) break;
    await sleep(REQUEST_PACING_MS);
  }
  return sent;
}

// Bounded concurrency (not Promise.all) — a client with many campaigns
// firing every campaign's paginated fetch simultaneously would still
// burst higher than necessary; 8 comfortably parallelizes without
// getting anywhere near Instantly's 100 req/sec ceiling.
async function fetchSentEmailsForCampaigns(apiKey, campaignIds) {
  const perCampaign = await mapWithConcurrency(campaignIds, 8, (campaignId) =>
    fetchSentEmailsForCampaign(apiKey, campaignId)
  );
  return perCampaign.flat();
}

async function fetchAllCampaignMeta(apiKey) {
  const campaigns = [];
  let startingAfter = null;
  const limit = 100;
  while (true) {
    const params = { limit };
    if (startingAfter) params.starting_after = startingAfter;
    const data = await instantlyGet(apiKey, "/campaigns", params);
    const items = data.items || [];
    campaigns.push(...items);
    startingAfter = data.next_starting_after || null;
    if (!startingAfter || items.length < limit) break;
    await sleep(REQUEST_PACING_MS);
  }
  return campaigns;
}

async function fetchAllCustomTags(apiKey) {
  const tags = [];
  let startingAfter = null;
  const limit = 100;
  while (true) {
    const params = { limit };
    if (startingAfter) params.starting_after = startingAfter;
    const data = await instantlyGet(apiKey, "/custom-tags", params);
    const items = data.items || [];
    tags.push(...items);
    startingAfter = data.next_starting_after || null;
    if (!startingAfter || items.length < limit) break;
    await sleep(REQUEST_PACING_MS);
  }
  return tags;
}

async function fetchAllCustomTagMappings(apiKey) {
  const mappings = [];
  let startingAfter = null;
  const limit = 100;
  while (true) {
    const params = { limit };
    if (startingAfter) params.starting_after = startingAfter;
    const data = await instantlyGet(apiKey, "/custom-tag-mappings", params);
    const items = data.items || [];
    mappings.push(...items);
    startingAfter = data.next_starting_after || null;
    if (!startingAfter || items.length < limit) break;
    await sleep(REQUEST_PACING_MS);
  }
  return mappings;
}

// Real campaign-level tags come from custom-tag-mappings with
// resource_type 2 (campaign) — NOT campaign.email_tag_list. Verified: for
// one client, "PDF case study CTA" and "AI / MCP" are genuinely mapped
// (resource_type 2) to campaign a93c820a, but that campaign's own
// email_tag_list field only lists "maildoso" — which custom-tag-mappings
// shows is *only* ever mapped to accounts (resource_type 1), never to a
// campaign. email_tag_list was surfacing an account-level tag as if it
// were the campaign's tag, and hiding the real ones. This is the source
// that actually matches what you see in Instantly's own campaign tag panel.
function buildCampaignMetaMap(campaigns, tags, tagMappings) {
  const tagNameById = Object.fromEntries(tags.map((t) => [t.id, t.label]));

  const tagsByCampaignId = {};
  for (const m of tagMappings) {
    if (m.resource_type !== 2) continue;
    const name = tagNameById[m.tag_id];
    if (!name || EXCLUDED_TAG_NAMES.has(name.toLowerCase())) continue;
    (tagsByCampaignId[m.resource_id] ||= []).push(name);
  }

  const map = {};
  for (const c of campaigns) {
    map[c.id] = { name: c.name, tags: tagsByCampaignId[c.id] || [] };
  }
  return map;
}

// "First response time" per thread: not lead's-very-first-message to
// the-sender's-very-first-message — Instantly's own i_status is a thread-level
// tag, so a thread can carry inbound messages (e.g. an instant
// out-of-office autoresponder) before the message that actually made it
// "interested". What matters is which inbound message the sender was actually
// replying to: the one immediately preceding her first genuine reply
// (i.e. her first outbound message that comes after the lead's first
// inbound message — skips the original cold-outreach send itself).
function computeFirstResponseSeconds(opportunityEmails, sentEmails) {
  const byTime = (a, b) => new Date(a.timestamp_email).getTime() - new Date(b.timestamp_email).getTime();

  const inboundByThread = {};
  for (const e of opportunityEmails) {
    if (!e.thread_id) continue;
    (inboundByThread[e.thread_id] ||= []).push(e);
  }
  const outboundByThread = {};
  for (const e of sentEmails) {
    if (!e.thread_id) continue;
    (outboundByThread[e.thread_id] ||= []).push(e);
  }

  const result = {};
  for (const threadId of Object.keys(inboundByThread)) {
    const inbound = inboundByThread[threadId].slice().sort(byTime);
    const outbound = (outboundByThread[threadId] || []).slice().sort(byTime);
    const firstInboundTime = new Date(inbound[0].timestamp_email).getTime();

    const firstReply = outbound.find((o) => new Date(o.timestamp_email).getTime() > firstInboundTime);
    if (!firstReply) {
      result[threadId] = null; // no reply sent yet
      continue;
    }
    const firstReplyTime = new Date(firstReply.timestamp_email).getTime();

    let precedingInbound = inbound[0];
    for (const inb of inbound) {
      const t = new Date(inb.timestamp_email).getTime();
      if (t <= firstReplyTime) precedingInbound = inb;
      else break;
    }

    const deltaSeconds = Math.round((firstReplyTime - new Date(precedingInbound.timestamp_email).getTime()) / 1000);
    result[threadId] = deltaSeconds >= 0 ? deltaSeconds : null;
  }
  return result;
}

// Per-message reply status, keyed by the inbound email's own id — not
// thread-level. computeFirstResponseSeconds above answers "how long did the
// very first reply in this thread take" (for the Avg First Response KPI);
// this answers "has the sender replied to *this specific* message, and when" for
// every inbound message individually. Needed because a thread can have
// multiple exchanges over time — a lead's new message on a thread the sender
// already replied to once before must not inherit that old reply as if it
// answered the new message too.
function computeReplyStatusPerMessage(opportunityEmails, sentEmails) {
  const byTime = (a, b) => new Date(a.timestamp_email).getTime() - new Date(b.timestamp_email).getTime();

  const outboundByThread = {};
  for (const e of sentEmails) {
    if (!e.thread_id) continue;
    (outboundByThread[e.thread_id] ||= []).push(e);
  }
  for (const threadId of Object.keys(outboundByThread)) outboundByThread[threadId].sort(byTime);

  const result = {};
  for (const email of opportunityEmails) {
    const outbound = outboundByThread[email.thread_id] || [];
    const inboundTime = new Date(email.timestamp_email).getTime();
    const reply = outbound.find((o) => new Date(o.timestamp_email).getTime() > inboundTime);
    result[email.id] = reply ? { hasReplied: true, replyTimestamp: reply.timestamp_email } : { hasReplied: false, replyTimestamp: null };
  }
  return result;
}

async function supabaseUpsert(rows) {
  for (const batch of chunk(rows, 200)) {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/mi_events?on_conflict=source_id`, {
      method: "POST",
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates",
      },
      body: JSON.stringify(batch),
    });
    if (!res.ok) throw new Error(`Supabase upsert ${res.status}: ${await res.text()}`);
  }
}

// Threads flip status manually in Instantly (e.g. interested -> not
// interested), and the fetch above only ever returns currently-positive
// threads — a thread that's no longer positive just silently stops
// appearing in `emails`. Without this, its row from an earlier run would
// sit in mi_events forever showing as an opportunity. So each run: delete
// whatever's stored for this client that isn't in today's positive set.
async function deleteStaleOpportunities(clientId, currentSourceIds) {
  const existing = await fetch(
    `${SUPABASE_URL}/rest/v1/mi_events?client_id=eq.${clientId}&event_type=eq.instantly_opportunity&select=id,source_id`,
    { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } }
  ).then((r) => r.json());

  const staleIds = existing.filter((r) => !currentSourceIds.has(r.source_id)).map((r) => r.id);
  if (staleIds.length === 0) return 0;

  for (const batch of chunk(staleIds, 200)) {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/mi_events?id=in.(${batch.join(",")})`, {
      method: "DELETE",
      headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` },
    });
    if (!res.ok) throw new Error(`Supabase delete ${res.status}: ${await res.text()}`);
  }
  return staleIds.length;
}

// "Needs response" must reflect a real reply, not Instantly's own read/
// unread flag (someone could read a message in Instantly's Unibox without
// replying). This fetches each row's current `seen` and `ever_replied`
// values so both can only ever move false -> true, never regress — a
// manual "Handled" click stays handled even if this run's computed
// reply-state would otherwise be false, and `ever_replied` stays true
// permanently once a reply has ever happened (drives the undo button's
// label — "Needs Reply" vs "Needs Follow-up" — even after the row is later
// reset back to needing a reply).
async function fetchExistingStateBySourceId(clientId) {
  const rows = await fetch(
    `${SUPABASE_URL}/rest/v1/mi_events?client_id=eq.${clientId}&event_type=eq.instantly_opportunity&select=source_id,seen,ever_replied,follow_up_count`,
    { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } }
  ).then((r) => r.json());
  const map = {};
  for (const r of rows) map[r.source_id] = { seen: r.seen, everReplied: r.ever_replied, followUpCount: r.follow_up_count };
  return map;
}

async function processClient(clientConfig) {
  const apiKey = clientConfig.apiKey;
  const clientId = clientConfig.id;
  // fetchOpportunityEmails and fetchExistingStateBySourceId are
  // independent (one hits Instantly, one hits Supabase) — run together.
  const [emails, existingState] = await Promise.all([
    fetchOpportunityEmails(apiKey),
    fetchExistingStateBySourceId(clientId),
  ]);

  const opportunityCampaignIds = [...new Set(emails.map((e) => e.campaign_id).filter(Boolean))];
  // Both of these depend on `emails` but not on each other — run together.
  const [sentEmails, campaignMeta] = await Promise.all([
    opportunityCampaignIds.length > 0 ? fetchSentEmailsForCampaigns(apiKey, opportunityCampaignIds) : Promise.resolve([]),
    emails.length > 0
      ? Promise.all([fetchAllCampaignMeta(apiKey), fetchAllCustomTags(apiKey), fetchAllCustomTagMappings(apiKey)]).then(
          ([campaigns, tags, tagMappings]) => buildCampaignMetaMap(campaigns, tags, tagMappings)
        )
      : Promise.resolve({}),
  ]);
  const firstResponseByThread = computeFirstResponseSeconds(emails, sentEmails);
  const replyStatusByEmailId = computeReplyStatusPerMessage(emails, sentEmails);

  const rows = emails.map((email) => {
    const fromName = (email.from_address_json && email.from_address_json[0] && email.from_address_json[0].name) || "";
    const [firstName, ...rest] = fromName.split(" ").filter(Boolean);
    const lastName = rest.join(" ");
    const sourceId = `instantly_opportunity:${email.id}`;
    const replyStatus = replyStatusByEmailId[email.id];
    const existing = existingState[sourceId] || {};
    // ever_replied is thread-level ("has this thread had any genuine reply,
    // ever"), not per-message — a later unanswered message on a thread
    // already replied to once must still show "Needs Follow-up", not
    // "Needs Reply". That's exactly what computeFirstResponseSeconds
    // already answers per thread; reuse it here rather than the per-message
    // replyStatus (which is specific to *this* email, and correctly false
    // for a new message even though the thread has prior replies).
    const threadEverReplied = firstResponseByThread[email.thread_id] != null;
    const wasSeen = !!existing.seen;
    const nowSeen = wasSeen || replyStatus.hasReplied;
    // Only bump the counter on a genuinely new false->true transition this
    // run — a thread already marked seen (by a prior run or a manual
    // Handled click) doesn't get double-counted just because Instantly's
    // sent-log still shows the same old reply.
    const followUpCount = (existing.followUpCount || 0) + (!wasSeen && nowSeen ? 1 : 0);
    return {
      client_id: clientId,
      source_id: sourceId,
      event_type: "instantly_opportunity",
      source_tool: "instantly",
      date: email.timestamp_email || email.timestamp_created,
      prospect_id: email.lead || email.from_address_email || null,
      seen: nowSeen,
      ever_replied: !!existing.everReplied || threadEverReplied,
      follow_up_count: followUpCount,
      message_text: stripQuotedReply((email.body && email.body.text) || email.content_preview || ""),
      subject: email.subject || "",
      name: fromName || null,
      first_name: firstName || null,
      last_name: lastName || null,
      email: email.lead || email.from_address_email || null,
      label_names: [I_STATUS_LABEL[email.i_status] || "Interested"],
      custom_fields: {
        instantly_i_status: email.i_status,
        instantly_campaign_id: email.campaign_id,
        first_response_seconds: firstResponseByThread[email.thread_id] ?? null,
        // Timestamp of the reply to *this specific* message (not the
        // thread's first-ever reply) — used to detect a reply that's gone
        // >48h without the lead following up, i.e. needs a follow-up nudge.
        last_reply_at: replyStatus.replyTimestamp,
        cc_emails: (email.cc_address_email_list || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        campaign_name: (campaignMeta[email.campaign_id] || {}).name || null,
        campaign_tags: (campaignMeta[email.campaign_id] || {}).tags || [],
      },
    };
  });

  const currentSourceIds = new Set(rows.map((r) => r.source_id));
  const deleted = await deleteStaleOpportunities(clientId, currentSourceIds);
  if (deleted > 0) console.log(`${clientConfig.name}: removed ${deleted} thread(s) no longer positive`);

  // Stamp only after the write actually completes (or is confirmed
  // unnecessary) — previously this ran before supabaseUpsert, so a run that
  // failed partway through the write could still claim a successful pull.
  if (rows.length > 0) await supabaseUpsert(rows);
  await markToolSynced("instantly", clientId);
  return rows.length;
}

export default async () => {
  const clients = await fetchToolClients("instantly");
  // Each client is a separate Instantly workspace with its own independent
  // rate-limit budget (limit is per-workspace, not global — see note on
  // instantlyGet above), so there's no reason to serialize across clients.
  const results = await Promise.allSettled(clients.map((c) => processClient(c)));

  let total = 0;
  const errors = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") {
      total += result.value;
    } else {
      console.error(`Client ${clients[i].name} failed:`, result.reason);
      errors.push({ client: clients[i].name, error: String(result.reason) });
    }
  });
  return new Response(JSON.stringify({ ok: errors.length === 0, rows_written: total, errors }), {
    headers: { "Content-Type": "application/json" },
  });
};

export const config = {
  schedule: "0 6 * * *", // daily at 6am UTC, same as the other rollups
};
