-- ============================================================
-- Akshayam's FY 2026-27 collection budget: the firm's 108% rule (067) is
-- applied to half of Akshayam's revenue budget only; the other half is
-- budgeted as it is. 0.5 x 1.08 + 0.5 = 104% of revenue - Rs 1.55 cr of
-- revenue gives Rs 1.612 cr of collection, not Rs 1.674 cr.
--
-- Derived from each vertical's revenue row, as 067 does, so the two cannot
-- drift apart. RBJV stays at 108%. The pages read the same rule from
-- scorecard-budget.ts (collectionBudgetRatio); this keeps the stored rows
-- the pages fall back on in step with it.
-- ============================================================

update budgets c
   set annual_amount = round(r.annual_amount * 1.04, 2)
  from budgets r, entities e
 where e.slug = 'akshayam'
   and c.entity_id = e.id and r.entity_id = e.id
   and c.measure = 'collection' and r.measure = 'revenue'
   and c.vertical_id is not distinct from r.vertical_id
   and c.fy_start_year = 2026 and r.fy_start_year = 2026;
