-- ============================================================
-- The cash statement's forecast, as keyed.
--
-- The cash statement (direct method) shows the year's months as actuals from the ledger up to
-- the last month posted, and a forecast after it. A forecast figure starts from the budget
-- (expenses, collections) or from nil (statutory payments and the like) and any cell can be
-- overwritten; what is keyed is kept here, per company, month and statement line. Clearing a
-- cell deletes its row, so it falls back to the budget again.
-- ============================================================

create table cash_forecast_inputs (
  entity_id  int  not null references entities(id) on delete cascade,
  -- first day of the month
  month      date not null,
  -- the statement line (src/lib/reports/cash-statement.ts)
  line_code  text not null,
  -- as shown on the statement: a payment line holds the amount paid, positive
  amount     numeric(18,2) not null,
  updated_by int references users(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (entity_id, month, line_code)
);
