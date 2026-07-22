import { fetchToolClients, markToolSynced } from "./lib/client-integrations.mjs";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const DAYS_BACK = parseInt(process.env.DAYS_BACK || "1", 10);

function dateRange(daysBack) {
  // Explicit override for one-off historical backfills outside the normal
  // trailing-window cron run — only takes effect when both are set.
  if (process.env.START_DATE && process.env.END_DATE) {
    return { start_date: process.env.START_DATE, end_date: process.env.END_DATE };
  }
  const end = new Date();
  const start = new Date();
  start.setDate(start.getDate() - daysBack);
  const fmt = (d) => d.toISOString().slice(0, 10);
  return { start_date: fmt(start), end_date: fmt(end) };
}

function domainOf(email) {
  if (!email || !email.includes("@")) return null;
  return email.split("@")[1].toLowerCase();
}

async function instantlyGet(apiKey, path) {
  const res = await fetch(`https://api.instantly.ai/api/v2${path}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!res.ok) throw new Error(`Instantly GET ${path} failed: ${res.status} ${await res.text()}`);
  return res.json();
}

async function instantlyPost(apiKey, path, body) {
  const res = await fetch(`https://api.instantly.ai/api/v2${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Instantly POST ${path} failed: ${res.status} ${await res.text()}`);
  return res.json();
}

function chunk(array, size) {
  const chunks = [];
  for (let i = 0; i < array.length; i += size) chunks.push(array.slice(i, i + size));
  return chunks;
}

// Paginate through a list endpoint using starting_after
async function fetchAllPages(apiKey, path) {
  let items = [];
  let startingAfter = null;
  for (let i = 0; i < 20; i++) {
    const sep = path.includes("?") ? "&" : "?";
    const url = startingAfter ? `${path}${sep}starting_after=${encodeURIComponent(startingAfter)}` : path;
    const page = await instantlyGet(apiKey, url);
    items = items.concat(page.items || []);
    if (!page.next_starting_after) break;
    startingAfter = page.next_starting_after;
  }
  return items;
}

// Upsert rows in bulk (one request per batch) rather than one row at a time —
// with dozens of accounts times weeks of backfill, row-at-a-time upserts are
// slow enough to blow past function timeouts.
async function upsertRollups(rows) {
  for (const batch of chunk(rows, 500)) {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/daily_rollups?on_conflict=client_id,date,email_account_key,campaign_id_key`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
          Prefer: "resolution=merge-duplicates",
        },
        body: JSON.stringify(batch),
      }
    );
    if (!res.ok) throw new Error(`Supabase upsert failed: ${res.status} ${await res.text()}`);
  }
}

export async function processClient(clientConfig) {
  const apiKey = clientConfig.apiKey;
  const clientId = clientConfig.id;
  const { start_date, end_date } = dateRange(DAYS_BACK);

  // Resolve all custom tags (id -> name) for this client's workspace
  const tags = await fetchAllPages(apiKey, "/custom-tags?limit=100");
  const tagNameById = Object.fromEntries(tags.map((t) => [t.id, t.label]));

  // All accounts. Accounts do NOT carry a tag_ids field on the account object
  // itself (unlike campaigns, which do) — tag assignments for accounts only
  // exist in the separate custom-tag-mappings resource (resource_type 1 =
  // account), so that has to be fetched and joined separately.
  const accounts = await fetchAllPages(apiKey, "/accounts?limit=100");
  const tagMappings = await fetchAllPages(apiKey, "/custom-tag-mappings?limit=100");
  const accountTagIds = {};
  for (const m of tagMappings) {
    if (m.resource_type !== 1) continue;
    if (!accountTagIds[m.resource_id]) accountTagIds[m.resource_id] = [];
    accountTagIds[m.resource_id].push(m.tag_id);
  }

  // All campaigns and their tag assignments
  const campaigns = await fetchAllPages(apiKey, "/campaigns?limit=100");
  const campaignTagIds = {};
  const campaignNameById = {};
  for (const c of campaigns) {
    campaignTagIds[c.id] = c.email_tag_list || [];
    campaignNameById[c.id] = c.name;
  }

  const emails = accounts.map((a) => a.email);
  if (emails.length === 0) return 0;

  // Warm-up sent per account per day (API caps requests at 100 emails, so batch)
  const emailBatches = chunk(emails, 100);
  let warmupByEmailDate = {};
  for (const batch of emailBatches) {
    const warmup = await instantlyPost(apiKey, "/accounts/warmup-analytics", { emails: batch });
    Object.assign(warmupByEmailDate, warmup.email_date_data || {});
  }

  // Cold sent / bounced / replies per account per day (same 100-email cap applies)
  let accountDaily = [];
  for (const batch of emailBatches) {
    const rows = await instantlyGet(
      apiKey,
      `/accounts/analytics/daily?emails=${batch.join(",")}&start_date=${start_date}&end_date=${end_date}`
    );
    accountDaily = accountDaily.concat(rows);
  }

  // Account-level rows (campaign_id null) — warmup, bounces, replies by inbox/tag/domain.
  // Built from the union of (email, date) keys present in either accountDaily or
  // warmupByEmailDate — an account can have warmup activity on a day with zero
  // cold sends (e.g. still warming up, not yet in an active campaign), and a
  // row keyed only off accountDaily would silently drop that day's warmup data.
  const accountDailyByKey = {};
  for (const row of accountDaily) {
    accountDailyByKey[`${row.email_account}\0${row.date}`] = row;
  }

  const accountRowKeys = new Set(Object.keys(accountDailyByKey));
  for (const [email, dateMap] of Object.entries(warmupByEmailDate)) {
    for (const date of Object.keys(dateMap)) {
      accountRowKeys.add(`${email}\0${date}`);
    }
  }

  const accountRows = Array.from(accountRowKeys).map((key) => {
    const [email, date] = key.split("\0");
    const row = accountDailyByKey[key] || {};
    const tagIds = accountTagIds[email] || [];
    const warmupSent = (warmupByEmailDate[email] || {})[date]?.sent || 0;

    return {
      client_id: clientId,
      date,
      email_account: email,
      domain: domainOf(email),
      campaign_id: null,
      campaign_name: null,
      account_tag_ids: tagIds,
      account_tag_names: tagIds.map((id) => tagNameById[id]).filter(Boolean),
      campaign_tag_ids: [],
      campaign_tag_names: [],
      warmup_sent: warmupSent,
      cold_sent: row.sent || 0,
      bounced: row.bounced || 0,
      replies: row.replies || 0,
      unique_replies: row.unique_replies || 0,
    };
  });

  // Campaign-level rows (email_account null) — sent/replies by campaign/tag.
  // Bounce counts aren't in /campaigns/analytics/daily at all, but the summary
  // endpoint (/campaigns/analytics, no "/daily") does expose bounced_count and
  // accepts start_date/end_date — scoped to a single day it returns that day's
  // real bounce count, so one call per (campaign, active day) gets us per-day
  // campaign-level bounces.
  const campaignRows = [];
  for (const campaignId of Object.keys(campaignNameById)) {
    const dailyRows = await instantlyGet(
      apiKey,
      `/campaigns/analytics/daily?campaign_id=${campaignId}&start_date=${start_date}&end_date=${end_date}`
    );
    const tagIds = campaignTagIds[campaignId] || [];

    const bounceByDate = {};
    const bounceResults = await Promise.all(
      dailyRows.map((day) =>
        instantlyGet(apiKey, `/campaigns/analytics?id=${campaignId}&start_date=${day.date}&end_date=${day.date}`)
          .then((rows) => ({ date: day.date, bounced: rows[0]?.bounced_count || 0 }))
      )
    );
    for (const { date, bounced } of bounceResults) {
      bounceByDate[date] = bounced;
    }

    for (const day of dailyRows) {
      campaignRows.push({
        client_id: clientId,
        date: day.date,
        email_account: null,
        domain: null,
        campaign_id: campaignId,
        campaign_name: campaignNameById[campaignId],
        account_tag_ids: [],
        account_tag_names: [],
        campaign_tag_ids: tagIds,
        campaign_tag_names: tagIds.map((id) => tagNameById[id]).filter(Boolean),
        warmup_sent: 0,
        cold_sent: day.sent || 0,
        bounced: bounceByDate[day.date] || 0,
        replies: day.replies || 0,
        unique_replies: day.unique_replies || 0,
      });
    }
  }

  await upsertRollups([...accountRows, ...campaignRows]);
  await markToolSynced("instantly", clientId);
  return accountRows.length + campaignRows.length;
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
  // Twice daily (2026-07-15) — incremental 1-day window per
  // run, idempotent upserts, comfortably fast (see PENDING.md for the
  // measured timing/rate-limit-headroom analysis behind this). Deliberately
  // NOT applied to heyreach-rollup.mjs/opportunity-rollup.mjs — both were
  // still fragile at 1x/day as of this change; doubling their frequency
  // would just fail twice as often, not help.
  schedule: "0 6,18 * * *",
};
