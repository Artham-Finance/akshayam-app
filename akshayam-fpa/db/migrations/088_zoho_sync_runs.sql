-- ============================================================
-- The Wednesday and Thursday evening sync from Zoho Books: a log of each run.
--
-- mode 'load' replaces the reports' figures the way an upload does; 'check' reads
-- Zoho and compares it with what is loaded, and changes nothing.
-- ============================================================

create table zoho_sync_runs (
  id          serial primary key,
  run_date    date        not null,
  trigger     text        not null check (trigger in ('scheduled', 'manual')),
  mode        text        not null check (mode in ('load', 'check')),
  status      text        not null default 'running' check (status in ('running', 'done', 'failed')),
  -- the companies the run covers
  entity_ids  int[]       not null,
  -- one entry per company: what each report returned, or why it was refused
  detail      jsonb       not null default '[]'::jsonb,
  started_by  int         references users(id) on delete set null,
  started_at  timestamptz not null default now(),
  finished_at timestamptz
);

-- One run at a time: the box is small, and two loads would only undo each other.
create unique index zoho_sync_runs_one_running_idx
  on zoho_sync_runs ((true)) where status = 'running';

create index zoho_sync_runs_recent_idx on zoho_sync_runs (started_at desc);
