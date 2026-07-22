import { fetchToolClients, markToolSynced } from "./lib/client-integrations.mjs";

// Multi-client version of the pull that originally lived (single-client,
// env-var-driven) at Client Dashboard:Portal/netlify/functions/instantly-rollup.js
// and has been populating client_outreach_rollups rows correctly.
// Tag/campaign/bounce-allocation logic below is unchanged from that version.
// The client list itself now comes from client_integrations (tool=instantly,
// enabled=true) via the shared lib, not a static clients.json — any client
// connected through the portal's Connected Tools panel is picked up
// automatically, with no code change or redeploy.
//
// Angle (tag label -> code) mapping used to be a single global
// campaign-tags.json shared by every client — deleted now that angles are
// per-client, staff-editable from the Dashboard's Angles panel, and read
// per client from client_angles below (fetchClientAngleMap).

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const DAYS_BACK = parseInt(process.env.DAYS_BACK || "1", 10);

const INSTANTLY_BASE = "https://api.instantly.ai/api/v2";

function dateStr(d) {
  return d.toISOString().slice(0, 10);
}
function buildDateRange(daysBack) {
  const end = new Date();
  const start = new Date();
  start.setDate(start.getDate() - daysBack);
  return { startDate: dateStr(start), endDate: dateStr(end) };
}
function chunk(array, size) {
  const chunks = [];
  for (let i = 0; i < array.length; i += size) chunks.push(array.slice(i, i + size));
  return chunks;
}

// /accounts/analytics/daily rejects ranges over 31 days ("Analytics date
// range cannot exceed 31 days"), unlike /campaigns/analytics/daily which
// accepts arbitrarily wide ranges — so backfills longer than 31 days need
// this split into windows, or bounce data silently comes back empty.
function splitDateRangeMax31Days(startDate, endDate) {
  const windows = [];
  let windowStart = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  while (windowStart <= end) {
    const windowEnd = new Date(Math.min(windowStart.getTime() + 30 * 86400000, end.getTime()));
    windows.push({ start: dateStr(windowStart), end: dateStr(windowEnd) });
    windowStart = new Date(windowEnd.getTime() + 86400000);
  }
  return windows;
}

async function instantlyGet(apiKey, endpoint, params = {}) {
  const url = new URL(`${INSTANTLY_BASE}${endpoint}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${apiKey}` } });
  if (!res.ok) throw new Error(`Instantly ${endpoint} ${res.status}: ${await res.text()}`);
  return res.json();
}

// Per-client tag-label -> code map, from the Angles editor's saved rows
// (unmapped angles, instantly_tag_label null, are excluded — nothing to
// match campaigns against yet).
async function fetchClientAngleMap(clientId) {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/client_angles?client_id=eq.${clientId}&select=code,instantly_tag_label`,
    { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } }
  );
  if (!res.ok) throw new Error(`Supabase client_angles fetch failed: ${res.status} ${await res.text()}`);
  const rows = await res.json();
  const map = {};
  for (const r of rows) if (r.instantly_tag_label) map[r.instantly_tag_label] = r.code;
  return map;
}

// Step 1a: fetch all custom tags and build UUID -> abbrev map using tag labels.
async function buildTagUuidToAbbrev(apiKey, tagNameToAbbrev) {
  const uuidToAbbrev = {};
  let startingAfter = null;
  const limit = 100;
  while (true) {
    const params = { limit };
    if (startingAfter) params.starting_after = startingAfter;
    const data = await instantlyGet(apiKey, "/custom-tags", params);
    const items = Array.isArray(data) ? data : (data.items || []);
    for (const tag of items) {
      const abbrev = tagNameToAbbrev[tag.label];
      if (abbrev) uuidToAbbrev[tag.id] = abbrev;
    }
    startingAfter = data.next_starting_after || null;
    if (!startingAfter || items.length < limit) break;
  }
  return uuidToAbbrev;
}

// Step 1b: for each recognized tag UUID, fetch campaigns filtered by that tag_id.
async function fetchCampaignTagMap(apiKey, uuidToAbbrev) {
  const campaignTagLookup = {};
  for (const [uuid, abbrev] of Object.entries(uuidToAbbrev)) {
    let startingAfter = null;
    const limit = 100;
    while (true) {
      const params = { limit, tag_id: uuid };
      if (startingAfter) params.starting_after = startingAfter;
      const data = await instantlyGet(apiKey, "/campaigns", params);
      const items = Array.isArray(data) ? data : (data.items || data.data || []);
      for (const campaign of items) campaignTagLookup[campaign.id] = abbrev;
      startingAfter = data.next_starting_after || null;
      if (!startingAfter || items.length < limit) break;
    }
  }
  return campaignTagLookup;
}

async function fetchAllCampaigns(apiKey) {
  const campaigns = [];
  let startingAfter = null;
  const limit = 100;
  while (true) {
    const params = { limit };
    if (startingAfter) params.starting_after = startingAfter;
    const data = await instantlyGet(apiKey, "/campaigns", params);
    const items = Array.isArray(data) ? data : (data.items || data.data || []);
    campaigns.push(...items);
    startingAfter = data.next_starting_after || null;
    if (!startingAfter || items.length < limit) break;
  }
  return campaigns;
}

async function fetchAllAccountEmails(apiKey) {
  const emails = [];
  let startingAfter = null;
  const limit = 100;
  while (true) {
    const params = { limit };
    if (startingAfter) params.starting_after = startingAfter;
    const data = await instantlyGet(apiKey, "/accounts", params);
    const items = Array.isArray(data) ? data : (data.items || []);
    for (const a of items) if (a.email) emails.push(a.email);
    startingAfter = data.next_starting_after || null;
    if (!startingAfter || items.length < limit) break;
  }
  return emails;
}

async function supabaseUpsert(rows) {
  for (const batch of chunk(rows, 200)) {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/client_outreach_rollups?on_conflict=client_id,date,campaign_id`,
      {
        method: "POST",
        headers: {
          apikey: SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates",
        },
        body: JSON.stringify(batch),
      }
    );
    if (!res.ok) throw new Error(`Supabase upsert ${res.status}: ${await res.text()}`);
  }
}

// Exported (not just used internally) so refresh-client-campaigns.mjs can
// call it directly for one client, on demand, without duplicating any of
// this logic — see that file for the staff-triggered "Refresh now" path.
export async function processClient(clientConfig) {
  const apiKey = clientConfig.apiKey;
  const clientId = clientConfig.id;
  const { startDate, endDate } = buildDateRange(DAYS_BACK);

  // Recognized angle tags (per client, from client_angles) are applied
  // where they exist, but a campaign without one is still included —
  // labeled "General" rather than excluded. Previously any client with
  // zero campaigns matching the (global, hardcoded) tag map got skipped
  // entirely, which silently dropped real campaign data for any client not
  // using that specific tagging convention.
  const tagNameToAbbrev = await fetchClientAngleMap(clientId);
  const uuidToAbbrev = await buildTagUuidToAbbrev(apiKey, tagNameToAbbrev);
  const campaignTagLookup = await fetchCampaignTagMap(apiKey, uuidToAbbrev);
  const allCampaigns = await fetchAllCampaigns(apiKey);
  if (allCampaigns.length === 0) {
    console.warn(`${clientConfig.name}: no campaigns found in Instantly — skipping.`);
    return 0;
  }

  // Account-level bounce data (all accounts, daily) — Instantly requires the
  // `emails` filter or this 413s once a workspace has enough accounts.
  let accountRows = [];
  try {
    const emails = await fetchAllAccountEmails(apiKey);
    for (const batch of chunk(emails, 100)) {
      for (const w of splitDateRangeMax31Days(startDate, endDate)) {
        const acctData = await instantlyGet(apiKey, "/accounts/analytics/daily", {
          emails: batch.join(","),
          start_date: w.start,
          end_date: w.end,
        });
        const rows = Array.isArray(acctData) ? acctData : (acctData.data || []);
        accountRows = accountRows.concat(rows);
      }
    }
  } catch (err) {
    console.warn(`${clientConfig.name}: account analytics fetch failed, bounce data will be 0:`, err.message);
  }

  const accountDailyTotals = {};
  for (const row of accountRows) {
    const d = row.date ? row.date.slice(0, 10) : null;
    if (!d) continue;
    if (!accountDailyTotals[d]) accountDailyTotals[d] = { totalSent: 0, totalBounced: 0 };
    accountDailyTotals[d].totalSent += row.sent || 0;
    accountDailyTotals[d].totalBounced += row.bounced || 0;
  }

  const allCampaignRows = [];
  for (const campaign of allCampaigns) {
    const campaignId = campaign.id;
    const tag = campaignTagLookup[campaignId] || "General";
    let rows = [];
    try {
      // Instantly omits days with zero activity from this response instead
      // of returning explicit zero rows.
      const data = await instantlyGet(apiKey, "/campaigns/analytics/daily", {
        campaign_id: campaignId,
        start_date: startDate,
        end_date: endDate,
      });
      rows = Array.isArray(data) ? data : (data.data || []);
    } catch (err) {
      console.warn(`${clientConfig.name}: campaign ${campaignId} analytics fetch failed:`, err.message);
      continue;
    }
    if (rows.length === 0) {
      // Zero activity in this window doesn't mean the campaign doesn't
      // exist — a just-created or genuinely-dormant campaign would
      // otherwise never get a single row and stay permanently invisible
      // on the Campaigns tab (reported 2026-07-15: she could see
      // campaigns in Instantly/HeyReach that never showed up here). One
      // placeholder row, dated at the campaign's own creation date rather
      // than "today", so every future sync's upsert lands on the exact
      // same (client_id, date, campaign_id) key instead of piling up a
      // new empty row per day.
      const createdDate = campaign.timestamp_created ? campaign.timestamp_created.slice(0, 10) : dateStr(new Date());
      allCampaignRows.push({
        tag, campaign_id: campaignId, campaign_name: campaign.name, status: campaign.status,
        date: createdDate, sent: 0, new_leads_contacted: 0, replies: 0, unique_replies: 0,
        opportunities: 0, unique_opportunities: 0,
      });
      continue;
    }
    for (const row of rows) {
      const d = row.date ? row.date.slice(0, 10) : null;
      if (!d) continue;
      allCampaignRows.push({
        tag,
        campaign_id: campaignId,
        campaign_name: campaign.name,
        status: campaign.status,
        date: d,
        sent: row.sent || 0,
        new_leads_contacted: row.new_leads_contacted || 0,
        replies: row.replies || 0,
        unique_replies: row.unique_replies || 0,
        // row.opportunities/unique_opportunities are confirmed unreliable —
        // this daily endpoint undercounts opportunities specifically
        // (verified against Instantly's own non-daily aggregate endpoint for
        // the same campaigns/date-range: daily summed to 9, aggregate said
        // 21, mi_events independently agreed with the aggregate). sent/
        // replies from this same endpoint were NOT affected. Still stored
        // (no accurate per-day alternative exists), but nothing downstream
        // should sum this column expecting a correct total — see README.md.
        opportunities: row.opportunities || 0,
        unique_opportunities: row.unique_opportunities || 0,
      });
    }
  }

  // Bounces aren't exposed per-campaign, so allocate each day's total
  // account-level bounces proportionally by each campaign's share of that
  // day's total sent volume.
  const dayCampaignSentTotal = {};
  for (const row of allCampaignRows) {
    dayCampaignSentTotal[row.date] = (dayCampaignSentTotal[row.date] || 0) + row.sent;
  }

  const upsertRows = allCampaignRows.map((row) => {
    const dayTotals = accountDailyTotals[row.date] || { totalSent: 0, totalBounced: 0 };
    const dayTotal = dayCampaignSentTotal[row.date] || 0;
    const share = dayTotal > 0 ? row.sent / dayTotal : 0;
    const bounced = Math.round(dayTotals.totalBounced * share);
    const bounce_rate = row.sent > 0 ? bounced / row.sent : 0;
    const follow_up_sent = Math.max(0, row.sent - row.new_leads_contacted);

    return {
      client_id: clientId,
      date: row.date,
      tag: row.tag,
      campaign_id: row.campaign_id,
      campaign_name: row.campaign_name,
      status: row.status,
      sent: row.sent,
      new_leads_contacted: row.new_leads_contacted,
      follow_up_sent,
      replies: row.replies,
      unique_replies: row.unique_replies,
      opportunities: row.opportunities,
      unique_opportunities: row.unique_opportunities,
      bounced,
      bounce_rate,
    };
  });

  if (upsertRows.length > 0) await supabaseUpsert(upsertRows);
  await markToolSynced("instantly", clientId);
  return upsertRows.length;
}

export default async () => {
  let total = 0;
  const errors = [];
  const clients = await fetchToolClients("instantly");
  for (const clientConfig of clients) {
    try {
      total += await processClient(clientConfig);
    } catch (err) {
      console.error(`Client ${clientConfig.name} failed:`, err);
      errors.push({ client: clientConfig.name, error: String(err) });
    }
  }
  return new Response(JSON.stringify({ ok: errors.length === 0, rows_written: total, errors }), {
    headers: { "Content-Type": "application/json" },
  });
};

export const config = {
  // Twice daily, same reasoning as instantly-rollup.mjs — see that file's
  // config comment and PENDING.md for the analysis. Not applied to
  // heyreach-rollup.mjs/opportunity-rollup.mjs, still fragile at 1x/day.
  schedule: "0 6,18 * * *",
};
