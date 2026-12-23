import { query } from "@/lib/db";
import { verticalScope, type Entity } from "@/lib/entity";

/**
 * The ten biggest customers of each vertical for a period, on fee revenue.
 *
 * Fee only: a reimbursement recharge (invoice or credit note flagged is_reimbursement) is client
 * cost passed on, never fee income, so it is left out as it is everywhere else on the Revenue tab.
 * Revenue is the fee invoiced less the credit notes raised in the same window - the register
 * behind the Revenue tab's "invoiced / credited" note - and a customer billed from two verticals
 * appears under each with that vertical's share.
 */

export interface TopCustomerRow {
  rank: number;
  customer: string;
  invoiced: number;
  credited: number;
  net: number;
  /** share of the vertical's net revenue, 0..1 */
  share: number;
  /** net revenue (invoiced less credit notes) in each month of the report, in the order of `months` */
  byMonth: number[];
}

export interface TopCustomersVertical {
  code: string;
  name: string;
  /** the ten, biggest first */
  top: TopCustomerRow[];
  /** the vertical's id, where the code stands for one vertical only (the consolidated view can have two) */
  id: number | null;
  /** every other customer of the vertical, as one line so the block adds up to the vertical */
  others: { count: number; invoiced: number; credited: number; net: number; byMonth: number[] };
  /** the vertical's net revenue in each month */
  byMonth: number[];
  invoiced: number;
  credited: number;
  net: number;
  customers: number;
}

export interface TopCustomersReport {
  start: string;
  end: string;
  /** the calendar months from start to end: "YYYY-MM" */
  months: string[];
  verticals: TopCustomersVertical[];
}

const EXCLUDED_STATUS = ["void", "rejected", "draft"];

export async function buildTopCustomersByVertical(opts: {
  entity: Entity;
  start: string;
  end: string;
  verticalId?: number | null;
  /** customers shown per vertical */
  limit?: number;
}): Promise<TopCustomersReport> {
  const { entity, start, end, verticalId = null, limit = 10 } = opts;

  const rows = await query<{
    code: string;
    name: string;
    sort_order: number;
    vid: number;
    customer: string;
    m: string;
    invoiced: number;
    credited: number;
  }>(
    `with inv as (
       select i.vertical_id, i.customer_name, to_char(i.invoice_date, 'YYYY-MM') as m, sum(i.amount_base)::float8 as amt
         from invoice_lines i
        where i.entity_id = any($1::int[]) and i.invoice_date between $2 and $3
          and not i.is_reimbursement and not (coalesce(i.status, '') = any($5))
          and ($4::int is null or i.vertical_id = $4)
          ${verticalScope("$6", "i.vertical_id")}
        group by i.vertical_id, i.customer_name, 3
     ), cn as (
       select c.vertical_id, c.customer_name, to_char(c.credit_note_date, 'YYYY-MM') as m, sum(c.cn_amount_base)::float8 as amt
         from credit_notes c
        where c.entity_id = any($1::int[]) and c.credit_note_date between $2 and $3
          and c.is_primary_row and not c.is_reimbursement and not (coalesce(c.status, '') = any($5))
          and ($4::int is null or c.vertical_id = $4)
          ${verticalScope("$6", "c.vertical_id")}
        group by c.vertical_id, c.customer_name, 3
     )
     select v.code, v.name, v.sort_order, v.id as vid, x.customer_name as customer, x.m,
            coalesce(inv.amt, 0)::float8 as invoiced, coalesce(cn.amt, 0)::float8 as credited
       from (select vertical_id, customer_name, m from inv union select vertical_id, customer_name, m from cn) x
       left join inv on inv.vertical_id is not distinct from x.vertical_id and inv.customer_name = x.customer_name and inv.m = x.m
       left join cn  on cn.vertical_id  is not distinct from x.vertical_id and cn.customer_name  = x.customer_name and cn.m = x.m
       join verticals v on v.id = x.vertical_id`,
    [entity.memberIds, start, end, verticalId, EXCLUDED_STATUS, entity.verticalIds],
  );

  // The calendar months of the window, first to last.
  const months: string[] = [];
  {
    const last = new Date(`${end.slice(0, 7)}-01T00:00:00Z`);
    for (let d = new Date(`${start.slice(0, 7)}-01T00:00:00Z`); d <= last; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) {
      months.push(d.toISOString().slice(0, 7));
    }
  }
  const monthIndex = new Map(months.map((m, i) => [m, i]));
  const blank = () => months.map(() => 0);

  // The same vertical code in both companies (the consolidated view) reads as one vertical.
  const byVertical = new Map<
    string,
    {
      code: string;
      name: string;
      sort: number;
      ids: Set<number>;
      customers: Map<string, { invoiced: number; credited: number; byMonth: number[] }>;
    }
  >();
  for (const r of rows) {
    const v = byVertical.get(r.code) ?? { code: r.code, name: r.name, sort: r.sort_order, ids: new Set<number>(), customers: new Map() };
    v.ids.add(Number(r.vid));
    const c = v.customers.get(r.customer) ?? { invoiced: 0, credited: 0, byMonth: blank() };
    c.invoiced += Number(r.invoiced);
    c.credited += Number(r.credited);
    const mi = monthIndex.get(r.m);
    if (mi !== undefined) c.byMonth[mi] += Number(r.invoiced) - Number(r.credited);
    v.customers.set(r.customer, c);
    byVertical.set(r.code, v);
  }

  const addUp = (list: { byMonth: number[] }[]) => months.map((_, i) => list.reduce((s, r) => s + r.byMonth[i], 0));

  const verticals: TopCustomersVertical[] = [...byVertical.values()]
    .map((v) => {
      const all = [...v.customers.entries()]
        .map(([customer, c]) => ({
          customer,
          invoiced: c.invoiced,
          credited: c.credited,
          net: c.invoiced - c.credited,
          byMonth: c.byMonth,
        }))
        .sort((a, b) => b.net - a.net || a.customer.localeCompare(b.customer));
      const net = all.reduce((s, r) => s + r.net, 0);
      const invoiced = all.reduce((s, r) => s + r.invoiced, 0);
      const credited = all.reduce((s, r) => s + r.credited, 0);
      const top = all.slice(0, limit).map((r, i) => ({ ...r, rank: i + 1, share: net !== 0 ? r.net / net : 0 }));
      const rest = all.slice(limit);
      return {
        code: v.code,
        name: v.name,
        sort: v.sort,
        id: v.ids.size === 1 ? [...v.ids][0] : null,
        top,
        others: {
          count: rest.length,
          invoiced: rest.reduce((s, r) => s + r.invoiced, 0),
          credited: rest.reduce((s, r) => s + r.credited, 0),
          net: rest.reduce((s, r) => s + r.net, 0),
          byMonth: addUp(rest),
        },
        byMonth: addUp(all),
        invoiced,
        credited,
        net,
        customers: all.length,
      };
    })
    .filter((v) => v.customers > 0)
    .sort((a, b) => a.sort - b.sort || b.net - a.net)
    .map(({ sort: _sort, ...v }) => v);

  return { start, end, months, verticals };
}
