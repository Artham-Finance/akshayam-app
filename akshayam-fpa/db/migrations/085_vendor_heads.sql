-- ============================================================
-- Vendor list: each vendor (the payee of a bill) and the head of expense its payments go to, with the
-- section of the cash flow statement it belongs to (operating, investing or financing).
--
-- Uploaded per company ("Vendor list" on the Upload tab) and read by the Cash Flow Statement: a payment
-- to a listed vendor goes to the vendor's head, whatever else the entry shows. A vendor listed as a
-- credit card has no head of its own - its payments are traced to the bills booked for the card, and
-- the heads are taken from those bills.
--
-- A file replaces the whole list of the company it is uploaded for.
-- ============================================================

alter type upload_kind add value if not exists 'vendor_heads';

create table vendor_heads (
  id            serial primary key,
  entity_id     integer not null references entities(id),
  upload_id     integer not null references uploads(id) on delete cascade,
  vendor_number text,
  vendor_name   text    not null,
  -- the name as the ledger writes a payee: lower case, single spaces
  vendor_key    text    not null,
  -- the "Expense Head" column as it was, and the head the statement uses (the "Exp head" column)
  source_head   text,
  head          text    not null,
  -- operating, investing, financing, or contra (a transfer between the firm's own cash)
  cash_flow     text    not null default 'operating',
  credit_card   boolean not null default false,
  sheet_row     integer,
  created_at    timestamptz not null default now(),
  unique (entity_id, vendor_key)
);

create index vendor_heads_entity_idx on vendor_heads (entity_id);
