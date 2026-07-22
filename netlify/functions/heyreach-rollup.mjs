// Pulls per-campaign daily LinkedIn stats from HeyReach into
// client_linkedin_rollups (the table the Campaigns tab's LinkedIn table
// and Campaign Log read from) — the campaign-level counterpart to
// heyreach-inbox-rollup.mjs, which fills Master Inbox from the same key.
//
// Field mapping below is CONFIRMED against a real HeyReach account (not
// guessed from docs — see the /stats/GetOverallStats response inspected
// while building this):
//   - Conn. Sent      = connectionsSent
//   - Conn. Accept    = connectionsAccepted
//   - DMs Sent        = totalMessageStarted + totalInmailStarted
//     (messagesSent/inmailMessagesSent stayed 0 even on days with real
//     campaign activity — totalMessageStarted/totalInmailStarted is what
//     actually reflects a campaign step firing, so that's "DMs sent" for
//     an outbound sequence, not the other two fields.)
//   - Replies         = totalMessageReplies + totalInmailReplies
//   - Positive        = autoTaggedInterested (HeyReach's own "interested"
//     auto-tag — the closest equivalent to Instantly's opportunity flag,
//     not a stand-in we invented)
//
// Campaign status is a STRING here (HeyReach), unlike Instantly's integer
// enum — only PAUSED and FINISHED have been observed on a real account;
// ACTIVE/DRAFT are mapped by their published names but unconfirmed live.
// An unrecognized value stores as null (renders as "Unknown" badge) and
// logs a warning rather than silently mis-classifying.

import { fetchToolClients, markToolSynced, mapWithConcurrency } from "./lib/client-integrations.mjs";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const DAYS_BACK = parseInt(process.env.HEYREACH_DAYS_BACK || "1", 10);

const HEYREACH_BASE = "https://api.heyreach.io/api/public";

const STATUS_MAP = { DRAFT: 0, ACTIVE: 1, IN_PROGRESS: 1, PAUSED: 2, FINISHED: 3, COMPLETED: 3 };

function buildDateRange(daysBack) {
  const end = new Date();
  const start = new Date();
  start.setDate(start.getDate() - daysBack);
  return { startDate: start.toISOString(), endDate: end.toISOString() };
}

function chunk(array, size) {
  const chunks = [];
  for (let i = 0; i < array.length; i += size) chunks.push(array.slice(i, i + size));
  return chunks;
}

async function heyreachPost(apiKey, path, body) {
  const res = await fetch(`${HEYREACH_BASE}${path}`, {
    method: "POST",
    headers: { "X-API-KEY": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HeyReach ${path} ${res.status}: ${await res.text()}`);
  return res.json();
}

async function fetchAllCampaigns(apiKey) {
  const campaigns = [];
  let offset = 0;
  const limit = 100;
  while (true) {
    const data = await heyreachPost(apiKey, "/campaign/GetAll", { offset, limit });
    const items = data.items || [];
    campaigns.push(...items);
    if (items.length < limit) break;
    offset += limit;
  }
  return campaigns;
}

async function upsertRollups(rows) {
  for (const batch of chunk(rows, 200)) {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/client_linkedin_rollups?on_conflict=client_id,date,campaign_id`, {
      method: "POST",
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates",
      },
      body: JSON.stringify(batch),
    });
    if (!res.ok) throw new Error(`Supabase upsert failed: ${res.status}: ${await res.text()}`);
  }
}

// Zero activity (or nothing to even query yet, e.g. no account assigned)
// doesn't mean the campaign doesn't exist — a just-created or genuinely-
// dormant campaign would otherwise never get a single row and stay
// permanently invisible on the Campaigns tab (reported 2026-07-15:
// she could see campaigns in HeyReach/Instantly that never showed up
// here). One placeholder row, dated at the campaign's own creation date
// rather than "today", so every future sync's upsert lands on the exact
// same (client_id, date, campaign_id) key instead of piling up a new
// empty row per day.
function placeholderRow(clientId, campaign, status) {
  const createdDate = campaign.creationTime ? campaign.creationTime.slice(0, 10) : new Date().toISOString().slice(0, 10);
  return {
    client_id: clientId,
    date: createdDate,
    campaign_id: String(campaign.id),
    campaign_name: campaign.name,
    status,
    connections_sent: 0,
    connections_accepted: 0,
    dms_sent: 0,
    replies: 0,
    positive: 0,
  };
}

// Extracted from the old sequential per-campaign loop so it can run under
// mapWithConcurrency below — returns this campaign's rows (or []).
async function fetchCampaignRows(apiKey, clientId, campaign, startDate, endDate) {
  const status = STATUS_MAP[campaign.status] ?? null;
  if (status === null) console.warn(`Unrecognized HeyReach campaign status "${campaign.status}" for campaign ${campaign.id} — stored as null.`);

  const accountIds = campaign.campaignAccountIds || [];
  if (!accountIds.length) return [placeholderRow(clientId, campaign, status)]; // GetOverallStats requires accountIds — nothing to query without one

  let stats;
  try {
    stats = await heyreachPost(apiKey, "/stats/GetOverallStats", {
      accountIds, campaignIds: [campaign.id], startDate, endDate,
    });
  } catch (err) {
    console.warn(`Campaign ${campaign.id} (${campaign.name}) stats fetch failed:`, err.message);
    return []; // genuine API error, not "no data" -- don't synthesize a placeholder over a fetch failure
  }

  const rows = [];
  for (const [isoDate, day] of Object.entries(stats.byDayStats || {})) {
    const connectionsSent = day.connectionsSent || 0;
    const connectionsAccepted = day.connectionsAccepted || 0;
    const dmsSent = (day.totalMessageStarted || 0) + (day.totalInmailStarted || 0);
    const replies = (day.totalMessageReplies || 0) + (day.totalInmailReplies || 0);
    const positive = day.autoTaggedInterested || 0;

    // HeyReach returns an explicit zero row for every day in range
    // (unlike Instantly, which omits them) — skip writing all-zero days
    // so an active-but-quiet campaign doesn't accumulate a permanent
    // trickle of empty rows. A campaign with NO non-zero days at all
    // still gets exactly one placeholder row below.
    if (!connectionsSent && !connectionsAccepted && !dmsSent && !replies && !positive) continue;

    rows.push({
      client_id: clientId,
      date: isoDate.slice(0, 10),
      campaign_id: String(campaign.id),
      campaign_name: campaign.name,
      status,
      connections_sent: connectionsSent,
      connections_accepted: connectionsAccepted,
      dms_sent: dmsSent,
      replies,
      positive,
    });
  }
  return rows.length > 0 ? rows : [placeholderRow(clientId, campaign, status)];
}

// Exported (not just used internally) so refresh-client-campaigns.mjs can
// call it directly for one client, on demand, without duplicating any of
// this logic — see that file for the staff-triggered "Refresh now" path.
export async function processClient(clientConfig) {
  const apiKey = clientConfig.apiKey;
  const clientId = clientConfig.id;
  const { startDate, endDate } = buildDateRange(DAYS_BACK);
  const campaigns = await fetchAllCampaigns(apiKey);

  // Previously one GetOverallStats call per campaign, fully sequential —
  // the dominant cost in this file (confirmed: 502 past ~40s at just 2
  // clients on 2026-07-15). No documented HeyReach rate limit to size
  // this against, so 8 is a conservative starting concurrency, not a
  // measured ceiling — worth revisiting if this ever 429s in practice.
  const perCampaignRows = await mapWithConcurrency(campaigns, 8, (campaign) =>
    fetchCampaignRows(apiKey, clientId, campaign, startDate, endDate)
  );
  const rows = perCampaignRows.flat();

  if (rows.length > 0) await upsertRollups(rows);
  await markToolSynced("heyreach", clientId);
  return rows.length;
}

export default async () => {
  const clients = await fetchToolClients("heyreach");
  // Each client is a separate HeyReach account with its own independent
  // rate-limit budget, same reasoning as opportunity-rollup.mjs — no
  // reason to serialize across clients.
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
  schedule: "15 6 * * *", // daily, offset 15min from the Instantly rollup
};
