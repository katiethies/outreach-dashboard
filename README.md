# Outreach Dashboard

A self-hosted reporting dashboard for cold email and LinkedIn outreach. It
pulls campaign data from your own Instantly and HeyReach accounts on a
schedule, stores it in your own Supabase project, and renders three tabs:

- **Dashboard** — daily send volume, replies, bounce rate, LinkedIn stats
- **Master Inbox** — positive replies needing a response, with follow-up tracking
- **Campaigns** — per-campaign performance, plus a campaign log with notes
  and an approve/feedback review workflow

Everything runs on one Netlify site and one Supabase project. No other
services are required.

---

## Stack

| Piece | What it is |
|---|---|
| `index.html` | The entire frontend — one file, no build step, no framework |
| `netlify/functions/*-rollup.mjs` | Scheduled data pulls from Instantly / HeyReach |
| `netlify/functions/*.mjs` (rest) | Write endpoints, called from the browser |
| `schema.sql` | Complete Postgres schema, run once in Supabase |

---

## Setup

End to end this takes about an hour. Nothing here is scripted on purpose —
every account involved is yours, so you create it and you hold the
credentials. Work top to bottom; the order matters in two places and both
are called out.

**If you were given a `seed/` folder** (your historical data from a previous
system), you'll import it at step 3. If you weren't, skip that step — the
dashboard starts empty and fills from your first data pull.

---

### 1. Create a Supabase project

This is your database. Create one at [supabase.com](https://supabase.com)
(the free tier is fine to start), then open the **SQL editor** and run
**`schema.sql`** from this repo, top to bottom. It creates all eight tables
plus the row-level-security policies, and it's safe to re-run.

Then go to **Project Settings → API** and copy three values — you'll need
all of them in step 5:

| Value | Used for |
|---|---|
| Project URL (`https://xxxx.supabase.co`) | Both frontend and server |
| `anon` / publishable key | Frontend. Safe to expose — RLS is what protects the data |
| `service_role` key | **Server only.** Bypasses RLS entirely. Never put it in `index.html` |

### 2. Point the frontend at your project

In `index.html`, near the top of the `<script>` block, replace two
placeholders with the values from step 1:

```js
const SUPABASE_URL      = "__SUPABASE_URL__";
const SUPABASE_ANON_KEY = "__SUPABASE_ANON_KEY__";
```

Use the **anon** key here, not `service_role`.

### 3. Import your historical data — *only if you were given a `seed/` folder*

**Order matters:** `schema.sql` (step 1) must already have run. `import.sql`
only inserts rows; it assumes the tables exist.

In the same Supabase SQL editor, run **`seed/import.sql`**. It's wrapped in
BEGIN/COMMIT and every statement is `ON CONFLICT DO NOTHING`, so it either
fully applies or does nothing, and re-running is harmless.

This creates your `clients` row for you — **so skip step 4 and do step 4b
instead.**

`seed/` contains real prospect email addresses. Keep it out of version
control; the included `.gitignore` already excludes it.

### 4. Create your dashboard identity

Every deployment identifies itself with a `client_token`. Generate a long
random one — `openssl rand -hex 24` — and keep it handy for step 5.

**4a. No seed data:**

```sql
insert into clients (name, client_token, is_staff, enabled_tabs)
values ('Your Company', '<your-generated-token>', true,
        array['inbox','campaigns']);
```

**4b. You imported seed data:** the row already exists with a placeholder
token. Update it — don't insert a second row:

```sql
update clients
   set client_token = '<your-generated-token>'
 where client_token = '__CLIENT_TOKEN__';
```

Two fields worth understanding:

- **`is_staff = true`** — you want this. It's what lets you connect tools,
  edit campaign notes, and control campaign visibility. See
  *Why `is_staff` matters* below; getting it wrong makes new campaigns
  invisible.
- **`enabled_tabs`** — which optional tabs appear. Dashboard is always on.

### 5. Deploy to Netlify

```bash
netlify sites:create --name your-outreach-dashboard
netlify deploy --prod
```

Then set four environment variables in **Netlify → Site configuration →
Environment variables**:

| Variable | Value |
|---|---|
| `SUPABASE_URL` | Project URL from step 1 |
| `SUPABASE_ANON_KEY` | anon key from step 1 |
| `SUPABASE_SERVICE_ROLE_KEY` | service_role key from step 1 |
| `CLIENT_TOKEN` | The token from step 4 |

**Set each one for all contexts, not just production.** A
production-scoped variable is invisible to preview deploys, and the
resulting failures look like unrelated bugs. Redeploy after setting them —
env var changes don't apply to an existing deploy.

### 6. Connect your sending tools

**No API keys came with this handover, deliberately** — you issue your own,
so nothing depends on a credential someone else controls and the old
system's keys can be revoked on their own schedule.

Generate a key in each tool you use:

- **Instantly** — Settings → Integrations → API
- **HeyReach** — Settings → API keys

Then open your deployed dashboard → **Dashboard** tab → **Connected Tools**,
paste each key, and save. Saving enables that tool and immediately pulls
data, so numbers appear within a minute or two.

If you imported seed data, these tools are already listed but **disabled and
without keys** — pasting a key is what switches each one on. Your imported
history shows up regardless; the keys are only needed for *new* data.

After that the scheduled pulls run on their own:

| Function | Schedule (UTC) | Fills |
|---|---|---|
| `instantly-rollup` | `0 6,18 * * *` | Dashboard send/bounce stats |
| `outreach-rollup` | `0 6,18 * * *` | Campaigns (cold email) |
| `heyreach-rollup` | `15 6 * * *` | Campaigns + Dashboard (LinkedIn) |
| `heyreach-inbox-rollup` | `30 6 * * *` | Master Inbox (LinkedIn replies) |
| `opportunity-rollup` | `0 6 * * *` | Master Inbox (email replies) |

There's also a **Refresh now** button on the Campaigns tab for an on-demand
pull (2-minute cooldown per tool).

### 7. Check it worked

- All three tabs load and your historical numbers appear
- **Connected Tools** shows each tool with a recent "last pull"
- Master Inbox lists replies (only positive-interest ones — see below)
- No errors in the browser console

---

## Troubleshooting

| Symptom | Cause |
|---|---|
| "Couldn't load this dashboard (identity check failed)" | `CLIENT_TOKEN` doesn't match any `clients.client_token`, or the env var isn't set for this context |
| Dashboard loads but every panel is empty | No tool connected yet, or the connected key is wrong — check Connected Tools for a "last pull" time |
| New campaigns never appear | Your `clients` row has `is_staff = false`; see *Why `is_staff` matters* |
| Works in production, broken on preview deploys | Env vars set for production only instead of all contexts |
| Server actions fail with 502 | `SUPABASE_SERVICE_ROLE_KEY` missing or wrong |

---

## Why `is_staff` matters

The dashboard has two modes. A **staff** identity can connect tools, edit
campaign notes, and toggle which campaigns are visible. A **client**
identity gets a read-mostly view.

This system was originally built for an agency running outreach *for*
clients, where staff curated what each client saw. Running it yourself, you
are both — so set `is_staff = true`.

One consequence to know about: a campaign with no notes row defaults to
`visible_to_client = false`. In staff mode you see everything regardless,
so this only matters if you later add a non-staff identity.

---

## HeyReach in Master Inbox

Nothing to configure. The same API key you paste into **Connected Tools**
drives all three HeyReach surfaces:

| Function | Schedule (UTC) | Fills |
|---|---|---|
| `heyreach-rollup` | `15 6 * * *` | Dashboard + Campaigns (LinkedIn stats) |
| `heyreach-inbox-rollup` | `30 6 * * *` | Master Inbox (LinkedIn replies) |

Master Inbox is a **positive-interest inbox**, not every reply. The pull
reads `inbox/GetConversationsV2` and keeps only conversations HeyReach has
tagged as interested — its auto-tag vocabulary is *Interested*, *Generic*
and *Not interested*, and only the first qualifies. Manual tags count too,
so overriding HeyReach's guess by hand is respected. This matches the
Instantly side, which takes only positive interest statuses.

Override the qualifying tags with `HEYREACH_POSITIVE_TAGS` (comma-separated)
if your account uses a custom tag for qualified replies.

Re-tagging is picked up on the next run: a conversation that stops
qualifying is removed from the inbox, and one newly tagged interested is
added. Reply state is derived from the message sequence:

- **Needs Reply** — their most recent message has no reply from you after it
- **Handled** — you sent something after their most recent message
- Response time is measured from their *first* message to your next one, so
  later back-and-forth doesn't inflate it

Connecting a key triggers an immediate pull, so replies appear within
seconds rather than waiting for the next scheduled run.

---

## Known gaps

- **`opportunity-rollup` can be slow.** It scans received-email history
  without a date bound and may time out on large accounts. The underlying
  API exposes no interest-status filter, so a naive date cutoff would
  wrongly delete still-open opportunities. A webhook-driven approach is the
  real fix.
- **Aimfox and Plusvibe** can be connected in the UI but have no data
  pipeline — nothing will populate.

---

## Local development

```bash
netlify dev
```

Note that `whoami.mjs` writes this site's own URL into `clients.dashboard_url`
on load, and deliberately refuses to do so for localhost — so running
locally will not corrupt your production value.
