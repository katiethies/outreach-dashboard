-- ═══════════════════════════════════════════════════════════════════════
-- Client Outreach Dashboard — consolidated Postgres/Supabase schema
--
-- Creates everything the three dashboard tabs need:
--
--   Dashboard    — outreach + LinkedIn rollups, connected tools, angles
--   Master Inbox — reply/lead events and their handled/follow-up state
--   Campaigns    — per-campaign rollups plus the staff-editable Campaign Log
--
-- Contents:
--   clients                   identity + per-client access token (RLS anchor)
--   daily_rollups             per-account/per-campaign deliverability rollups
--   client_outreach_rollups   per-campaign cold-email rollups (daily)
--   client_linkedin_rollups   per-campaign LinkedIn rollups (daily)
--   mi_events                 Master Inbox reply/lead events
--   campaign_notes            Campaign Log: notes, links, visibility, review
--   client_integrations       which outreach tools this client has connected
--   client_angles             per-client campaign "angle" labels/codes
--   request_client_id() / request_is_staff()  + row-level security policies
--
-- This file is idempotent: run it top-to-bottom in a fresh Supabase project,
-- and re-run it safely afterwards. Ordering matters — client_integrations
-- must exist before client_angles, whose seed derives from it.
-- ═══════════════════════════════════════════════════════════════════════


-- ───────────────────────────────────────────────────────────────────────
-- clients
-- ───────────────────────────────────────────────────────────────────────
-- Every dashboard user is represented by a row here. `client_token` is the
-- per-client secret sent as an `x-client-token` request header; it is what
-- the RLS helpers below resolve a request to. `is_staff` rows can read
-- across all clients; ordinary client rows can only read their own data.
create table if not exists clients (
  id                    uuid primary key default gen_random_uuid(),
  name                  text not null unique,
  -- Legacy key-resolution path, superseded by client_integrations.api_key /
  -- .api_key_env but still honoured as a fallback. Holds the *name* of a
  -- deploy env var, never the key itself.
  instantly_api_key_env text,
  client_token          text unique,
  is_staff              boolean not null default false,
  -- Which optional tabs this identity sees. The Dashboard tab is an
  -- unconditional baseline and is NOT listed here; everything else is
  -- opt-in. Values map to the page ids in index.html's PAGE_SLUGS.
  enabled_tabs          text[] not null default '{}',
  -- Staff-editable link to this client's own dashboard, used when a
  -- notification or report needs to deep-link back into the portal.
  dashboard_url         text,
  timestamp_created     timestamptz not null default now()
);

-- Columns added after the original table shipped; repeated here so this
-- file also upgrades an existing database rather than only creating one.
alter table clients alter column instantly_api_key_env drop not null;
alter table clients add column if not exists client_token  text unique;
alter table clients add column if not exists is_staff      boolean not null default false;
alter table clients add column if not exists dashboard_url text;


-- ───────────────────────────────────────────────────────────────────────
-- daily_rollups — deliverability monitoring
-- ───────────────────────────────────────────────────────────────────────
-- One row per email account per campaign per day. Distinct from
-- client_outreach_rollups below: this is inbox/deliverability health
-- (warmup, bounces, per-domain), not campaign performance analytics.
create table if not exists daily_rollups (
  id                 uuid primary key default gen_random_uuid(),
  client_id          uuid not null references clients(id),
  date               date not null,
  email_account      text,        -- null on campaign-level-only rows
  domain             text,        -- the part after @ in email_account; null if that is null
  campaign_id        text,        -- null on warmup-only rows
  campaign_name      text,
  account_tag_ids    text[] default '{}',
  account_tag_names  text[] default '{}',
  campaign_tag_ids   text[] default '{}',
  campaign_tag_names text[] default '{}',
  warmup_sent        integer not null default 0,
  cold_sent          integer not null default 0,
  bounced            integer not null default 0,
  replies            integer not null default 0,
  unique_replies     integer not null default 0,
  timestamp_created  timestamptz not null default now(),
  -- Postgres treats NULL != NULL in unique constraints, so a plain unique
  -- constraint over nullable email_account/campaign_id would never conflict
  -- with itself (account-level rows always have campaign_id null, campaign-
  -- level rows always have email_account null) and every upsert would just
  -- insert another duplicate. Coalescing to a sentinel through generated
  -- columns is what makes ON CONFLICT actually match an existing row.
  email_account_key  text generated always as (coalesce(email_account, '')) stored,
  campaign_id_key    text generated always as (coalesce(campaign_id, '')) stored,
  constraint daily_rollups_unique_key unique (client_id, date, email_account_key, campaign_id_key)
);

create index if not exists idx_rollups_date     on daily_rollups (date);
create index if not exists idx_rollups_client   on daily_rollups (client_id);
create index if not exists idx_rollups_account  on daily_rollups (email_account);
create index if not exists idx_rollups_campaign on daily_rollups (campaign_id);
create index if not exists idx_rollups_domain   on daily_rollups (domain);


-- ───────────────────────────────────────────────────────────────────────
-- client_outreach_rollups — cold email campaign analytics
-- ───────────────────────────────────────────────────────────────────────
-- Powers the Dashboard tab's charts and the Campaigns tab's per-campaign
-- breakdown. Storing campaign_name/status here means neither tab needs a
-- live API call to the sending platform on page load.
create table if not exists client_outreach_rollups (
  id                   uuid primary key default gen_random_uuid(),
  client_id            uuid not null references clients(id),
  date                 date not null,
  tag                  text not null,
  campaign_id          text not null,
  campaign_name        text,
  status               integer, -- platform campaign status: 0=Draft, 1=Active, 2=Paused, 3=Completed
  sent                 integer not null default 0,
  new_leads_contacted  integer not null default 0,
  follow_up_sent       integer not null default 0,
  replies              integer not null default 0,
  unique_replies       integer not null default 0,
  opportunities        integer not null default 0,
  unique_opportunities integer not null default 0,
  bounced              integer not null default 0,
  bounce_rate          numeric not null default 0,
  created_at           timestamptz not null default now(),
  unique (client_id, date, campaign_id)
);

alter table client_outreach_rollups add column if not exists campaign_name text;
alter table client_outreach_rollups add column if not exists status        integer;

create index if not exists idx_cor_date        on client_outreach_rollups (date);
create index if not exists idx_cor_client      on client_outreach_rollups (client_id);
create index if not exists idx_cor_client_date on client_outreach_rollups (client_id, date);


-- ───────────────────────────────────────────────────────────────────────
-- client_linkedin_rollups — LinkedIn campaign analytics
-- ───────────────────────────────────────────────────────────────────────
-- Kept as its own table rather than folded into client_outreach_rollups:
-- the metrics genuinely do not map 1:1 (connections sent/accepted have no
-- cold-email equivalent, and "sent" means something different per channel).
create table if not exists client_linkedin_rollups (
  id                   uuid primary key default gen_random_uuid(),
  client_id            uuid not null references clients(id),
  date                 date not null,
  campaign_id          text not null,
  campaign_name        text,
  status               integer,
  connections_sent     integer not null default 0,
  connections_accepted integer not null default 0,
  dms_sent             integer not null default 0,
  replies              integer not null default 0,
  positive             integer not null default 0,
  created_at           timestamptz not null default now(),
  unique (client_id, date, campaign_id)
);

create index if not exists idx_clr_date        on client_linkedin_rollups (date);
create index if not exists idx_clr_client      on client_linkedin_rollups (client_id);
create index if not exists idx_clr_client_date on client_linkedin_rollups (client_id, date);


-- ───────────────────────────────────────────────────────────────────────
-- mi_events — Master Inbox
-- ───────────────────────────────────────────────────────────────────────
-- One row per reply/lead event pulled from a connected outreach tool.
-- `source_id` is the upstream tool's own id for the event and carries a
-- unique constraint so repeated syncs upsert in place instead of
-- duplicating; it is also how a sync detects rows that have gone stale.
create table if not exists mi_events (
  id                  uuid primary key default gen_random_uuid(),
  client_id           uuid not null references clients(id),
  event_type          text not null,
  -- Which connected tool produced this row. Set explicitly rather than
  -- inferred by substring-matching event_type; event_type stays the tool's
  -- own event name, source_tool is what per-tool UI and logic key off.
  source_tool         text,
  source_id           text unique,
  date                timestamptz not null,
  workspace_id        text,
  workspace_name      text,
  prospect_id         text,
  thread_url          text,
  seen                boolean,
  -- Stamped when seen flips false -> true, cleared when it flips back.
  handled_at          timestamptz,
  -- One-way flag: set true when a thread is first marked handled, never
  -- cleared. Lets the UI distinguish "never replied" from "replied, then
  -- the handled flag was undone".
  ever_replied        boolean,
  -- Follow-up cadence is capped by total sends (1 initial reply + N nudges),
  -- not by elapsed days, so it needs a real counter rather than just the
  -- timestamp of the most recent send.
  follow_up_count     integer not null default 0,
  message_quantity    integer,
  message_stage       text,
  list_name           text,
  label_names         text[],
  message_text        text,
  subject             text,
  channel             text,
  channel_id          text,
  linkedin            boolean,
  name                text,
  first_name          text,
  last_name           text,
  email               text,
  to_name             text,
  to_address          text,
  from_name           text,
  from_address        text,
  reply_from          text,
  source_company_name text,
  job_title           text,
  deal_value          numeric,
  custom_fields       jsonb,
  created_at          timestamptz not null default now()
);

alter table mi_events add column if not exists source_tool     text;
alter table mi_events add column if not exists source_id       text;
alter table mi_events add column if not exists handled_at      timestamptz;
alter table mi_events add column if not exists ever_replied    boolean;
alter table mi_events add column if not exists follow_up_count integer not null default 0;

create index if not exists idx_mi_date        on mi_events (date);
create index if not exists idx_mi_client      on mi_events (client_id);
create index if not exists idx_mi_event_type  on mi_events (event_type);
create index if not exists idx_mi_prospect    on mi_events (prospect_id);
create index if not exists idx_mi_source_tool on mi_events (source_tool);


-- ───────────────────────────────────────────────────────────────────────
-- campaign_notes — the Campaigns tab's Campaign Log
-- ───────────────────────────────────────────────────────────────────────
-- One row per campaign staff has annotated. Merged with the two rollup
-- tables by campaign_id at render time: a campaign can have a note with no
-- rollup (a draft that has not sent yet) or a rollup with no note. Once a
-- logged draft starts sending, the rollup takes over as the source of
-- truth for name/tag/status/stats while the notes and links stay put.
--
-- Unique on (client_id, campaign_id) because every write path is an upsert
-- keyed on exactly that pair.
create table if not exists campaign_notes (
  id                       uuid primary key default gen_random_uuid(),
  client_id                uuid not null references clients(id) on delete cascade,
  campaign_id              text not null,
  campaign_name            text,
  tag                      text,
  status                   integer,
  notes                    text,
  campaign_copy_url        text,
  lead_list_url            text,
  -- Staff-controlled gate: client-facing views only render rows with this
  -- set, so staff can draft a log entry before revealing it.
  visible_to_client        boolean not null default false,
  -- Which KPI set applies to a manually-logged entry that has no rollup
  -- row yet to infer the channel from.
  channel                  text not null default 'cold_email'
                             check (channel in ('cold_email', 'linkedin')),
  -- Manual override for which section a card lives in (Drafted Campaigns
  -- vs Campaign Log). Null means "not manually set — infer from the
  -- platform's own status, where Draft = 0"; true/false is an explicit
  -- override for when the reported status cannot be trusted.
  is_draft                 boolean,
  -- Staff-entered target ship date, shown to the client as fixed text on
  -- the Drafted Campaigns card once set.
  intended_launch_date     date,
  -- review_status_updated_at stays null until the first save. The frontend
  -- keys off that (not off review_status itself, since 'not_reviewed' is
  -- both the default AND a real selectable option) to decide whether a
  -- card shows the editable control or the locked-in text + Edit link.
  review_status            text not null default 'not_reviewed'
                             check (review_status in ('not_reviewed','feedback_no_delay','hold_for_feedback','approved')),
  review_status_updated_at timestamptz,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  unique (client_id, campaign_id)
);

alter table campaign_notes add column if not exists channel text not null default 'cold_email';
alter table campaign_notes drop constraint if exists campaign_notes_channel_check;
alter table campaign_notes add constraint campaign_notes_channel_check
  check (channel in ('cold_email', 'linkedin'));

alter table campaign_notes add column if not exists is_draft                 boolean;
alter table campaign_notes add column if not exists intended_launch_date     date;
alter table campaign_notes add column if not exists review_status            text not null default 'not_reviewed';
alter table campaign_notes add column if not exists review_status_updated_at timestamptz;
alter table campaign_notes drop constraint if exists campaign_notes_review_status_check;
alter table campaign_notes add constraint campaign_notes_review_status_check
  check (review_status in ('not_reviewed','feedback_no_delay','hold_for_feedback','approved'));

create index if not exists idx_campaign_notes_client on campaign_notes (client_id);


-- ───────────────────────────────────────────────────────────────────────
-- client_integrations — which outreach tools are connected
-- ───────────────────────────────────────────────────────────────────────
-- Generalises a single hardcoded API-key column into one row per connected
-- tool, so adding a tool needs no schema change.
--
-- Two ways to resolve a credential, checked in this order:
--   api_key      the key itself, written by the Dashboard tab's staff-only
--                Connected Tools panel (paste and save)
--   api_key_env  the *name* of a deploy env var holding the key, so the
--                secret never lands in the database at all
--
-- Storing a raw key is a deliberate tradeoff for a working paste-and-save
-- UI. It is gated by the same RLS policy as everything else here (own row
-- or staff), and the frontend must only ever select this column inside the
-- staff-only panel and its write path — the "data pulled from" subtitle
-- query selects tool/last_synced_at/enabled and must stay that way.
create table if not exists client_integrations (
  id                 uuid primary key default gen_random_uuid(),
  client_id          uuid not null references clients(id) on delete cascade,
  tool               text not null,
  enabled            boolean not null default true,
  api_key            text,
  api_key_env        text,
  -- Env var name holding the shared secret for push-based (webhook) tools.
  webhook_secret_env text,
  config             jsonb not null default '{}'::jsonb,  -- tool-specific extras, e.g. a workspace id
  -- Stamped on every successful poll or received webhook event.
  last_synced_at     timestamptz,
  timestamp_created  timestamptz not null default now(),
  unique (client_id, tool)
);

alter table client_integrations add column if not exists api_key text;

-- Not every listed tool has a rollup pipeline yet; some are selectable and
-- connectable now, wired up to actually pull data later.
alter table client_integrations drop constraint if exists client_integrations_tool_check;
alter table client_integrations add constraint client_integrations_tool_check
  check (tool in ('instantly', 'plusvibe', 'aimfox', 'heyreach', 'underfive'));

create index if not exists idx_client_integrations_client on client_integrations (client_id);
create index if not exists idx_client_integrations_tool   on client_integrations (tool);

-- Carry over any pre-existing single-tool connection into this table.
insert into client_integrations (client_id, tool, api_key_env, enabled)
select id, 'instantly', instantly_api_key_env, true
from clients
where instantly_api_key_env is not null
on conflict (client_id, tool) do nothing;


-- ───────────────────────────────────────────────────────────────────────
-- client_angles — per-client campaign angle labels
-- ───────────────────────────────────────────────────────────────────────
-- The coloured code chips on the Dashboard and Campaigns tabs. Per-client
-- and staff-editable rather than one global hardcoded mapping, since each
-- client tags campaigns differently in their sending platform.
create table if not exists client_angles (
  id                  uuid primary key default gen_random_uuid(),
  client_id           uuid not null references clients(id) on delete cascade,
  name                text not null,   -- display label, e.g. "Case Study PDF"
  code                text not null,   -- short code on cards/legend/chips, e.g. "CS"
  -- Exact campaign tag label in the sending platform that this angle maps
  -- to; null means the angle exists but matches no campaigns yet.
  instantly_tag_label text,
  sort_order          integer not null default 0,
  created_at          timestamptz not null default now(),
  unique (client_id, code)
);

create index if not exists idx_client_angles_client on client_angles (client_id);

-- Starter angles, derived from whichever clients have an email connection
-- so a fresh Dashboard is not blank. Deliberately a SELECT rather than
-- literal ids — nothing here is hardcoded to a particular client. Edit or
-- delete these from the Dashboard tab at any time.
insert into client_angles (client_id, name, code, instantly_tag_label, sort_order)
select client_id, 'Case Study PDF', 'CS', 'PDF case study CTA', 0
from client_integrations where tool = 'instantly'
on conflict (client_id, code) do nothing;

insert into client_angles (client_id, name, code, instantly_tag_label, sort_order)
select client_id, 'Loom', 'LM', 'Loom CTA', 1
from client_integrations where tool = 'instantly'
on conflict (client_id, code) do nothing;


-- ═══════════════════════════════════════════════════════════════════════
-- Access control
-- ═══════════════════════════════════════════════════════════════════════
-- Every browser shares the same publishable anon key, so isolation cannot
-- come from the key. It comes from a per-client token sent as a custom
-- request header (x-client-token) and resolved by these two helpers, which
-- the policies below then use.

create or replace function request_client_id() returns uuid
language sql stable
set search_path = public
as $$
  select id from clients
  where client_token = (current_setting('request.headers', true)::json ->> 'x-client-token')
  limit 1
$$;

create or replace function request_is_staff() returns boolean
language sql stable
set search_path = public
as $$
  select coalesce(
    (select is_staff from clients
     where client_token = (current_setting('request.headers', true)::json ->> 'x-client-token')
     limit 1),
    false
  )
$$;

alter table clients                enable row level security;
alter table daily_rollups          enable row level security;
alter table client_outreach_rollups enable row level security;
alter table client_linkedin_rollups enable row level security;
alter table mi_events              enable row level security;
alter table campaign_notes         enable row level security;
alter table client_integrations    enable row level security;
alter table client_angles          enable row level security;

-- Note: none of these tables has an INSERT/UPDATE/DELETE policy, by design.
-- The browser only ever reads. Every write goes through a server-side
-- function holding the service-role key, which re-checks staff identity
-- itself before touching a row.

drop policy if exists "staff read clients" on clients;
create policy "staff read clients" on clients
  for select using (request_is_staff());

drop policy if exists "staff read daily_rollups" on daily_rollups;
create policy "staff read daily_rollups" on daily_rollups
  for select using (request_is_staff());

drop policy if exists "client or staff read outreach rollups" on client_outreach_rollups;
create policy "client or staff read outreach rollups" on client_outreach_rollups
  for select using (client_id = request_client_id() or request_is_staff());

drop policy if exists "client or staff read linkedin rollups" on client_linkedin_rollups;
create policy "client or staff read linkedin rollups" on client_linkedin_rollups
  for select using (client_id = request_client_id() or request_is_staff());

drop policy if exists "client or staff read mi events" on mi_events;
create policy "client or staff read mi events" on mi_events
  for select using (client_id = request_client_id() or request_is_staff());

drop policy if exists "client or staff read campaign_notes" on campaign_notes;
create policy "client or staff read campaign_notes" on campaign_notes
  for select using (client_id = request_client_id() or request_is_staff());

-- Read by both staff and the client's own portal: the Master Inbox
-- subtitle needs this on the client-facing view too, not just internally.
drop policy if exists "client or staff read client_integrations" on client_integrations;
create policy "client or staff read client_integrations" on client_integrations
  for select using (client_id = request_client_id() or request_is_staff());

drop policy if exists "client or staff read client_angles" on client_angles;
create policy "client or staff read client_angles" on client_angles
  for select using (client_id = request_client_id() or request_is_staff());
