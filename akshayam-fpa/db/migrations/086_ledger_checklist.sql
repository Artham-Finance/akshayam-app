-- ============================================================
-- Ledger checklist: the rules the Ledger review tab runs, uploaded per company.
--
-- The firm's "Ledger Scrutiny Checklist" workbook - head of expense, vendor and a numbered rule per line -
-- uploaded for a company ("GL review checklist" on the Upload tab). The Ledger review reads it in place of
-- the built-in checklist: each rule's wording decides how it is tested (a bill accounted, a bank payment
-- made, TDS deducted; anything else is a manual check), and each head is found in the company's chart of
-- accounts.
--
-- A file replaces the whole checklist of the company it is uploaded for. A company with none uploaded
-- keeps the built-in checklist.
-- ============================================================

alter type upload_kind add value if not exists 'ledger_checklist';

create table ledger_checklist (
  id         serial primary key,
  entity_id  integer not null references entities(id),
  upload_id  integer not null references uploads(id) on delete cascade,
  -- a block is a head and vendor with its rules; the rules of a block share a block_no
  block_no   integer not null,
  rule_no    integer not null,
  head       text    not null,
  vendor     text,
  -- the ledger accounts the head is booked to, as resolved against the company's chart when it was uploaded
  accounts   text[]  not null default '{}',
  -- how the ledger writes the payee, where it differs from the vendor
  payees     text[]  not null default '{}',
  -- null: the head is listed with no rule written yet
  rule_text  text,
  -- the test the rule's wording was read as (a RuleTest, as JSON)
  test       jsonb,
  omit_vendor boolean not null default false,
  sheet_row  integer,
  created_at timestamptz not null default now()
);

create index ledger_checklist_entity_idx on ledger_checklist (entity_id, block_no, rule_no);
