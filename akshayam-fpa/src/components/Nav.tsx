"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import clsx from "clsx";
import { EntitySwitcher } from "@/components/EntitySwitcher";
import { PeriodPicker } from "@/components/PeriodPicker";
import { UserMenu } from "@/components/UserMenu";
import type { Permission, Role } from "@/lib/auth/permissions";
import { HREF_TO_REPORT_CODE, type ReportCode } from "@/lib/auth/reports";
import { dateLabel } from "@/lib/format";
import type { PeriodCookie } from "@/lib/period-presets";

/**
 * Primary navigation. One row of labelled tabs, scrollable on narrow screens.
 * Deliberately flat - a management dashboard should never make someone hunt
 * through a menu to find the P&L.
 */

/**
 * The tabs, grouped so the eye reads them as three jobs: what happened, why,
 * and where. Overview stands on its own ahead of the groups.
 */
const OVERVIEW = { href: "/", label: "Overview" };

const GROUPS: { title: string; items: { href: string; label: string }[] }[] = [
  {
    title: "Core Financials",
    items: [
      { href: "/balance-sheet", label: "Balance Sheet" },
      { href: "/pnl", label: "Profit & Loss" },
      { href: "/cash-flow", label: "Cash Flow" },
      { href: "/cash-statement", label: "Cash Statement" },
    ],
  },
  {
    title: "Financial Planning & Analysis",
    items: [
      { href: "/budget-vs-actual", label: "Budget vs Actual" },
      { href: "/dupont", label: "DuPont Analysis" },
      { href: "/trend-analysis", label: "Trend Analysis" },
    ],
  },
  {
    title: "Vertical Performance",
    items: [
      { href: "/revenue", label: "Revenue" },
      { href: "/receivables", label: "Receivables" },
      { href: "/collections", label: "Collections" },
      { href: "/weekly-ratings", label: "MAK meeting" },
      { href: "/scorecard", label: "Vertical Performance Scorecard" },
    ],
  },
];

/**
 * Utility links, each with the permission that makes it worth showing.
 *
 * Hiding a link is presentation, not protection - the page behind it does its
 * own check. The point is that a viewer is not offered an Upload tab that
 * turns them away the moment they click it.
 */
const UTILITY: { href: string; label: string; needs: Permission }[] = [
  { href: "/upload", label: "Upload", needs: "data.upload" },
  { href: "/settings", label: "Settings", needs: "accounts.map" },
];

export function Nav({
  entities,
  currentSlug,
  period,
  periodLabel,
  periodFyBounds,
  ledgerWrittenTo,
  user,
  isSlice = false,
  reportAccess,
}: {
  entities: { slug: string; name: string }[];
  currentSlug: string;
  /** the global reporting-period choice, or null when the shell has no db */
  period: PeriodCookie | null;
  periodLabel: string;
  periodFyBounds: { start: string; end: string } | null;
  /** the latest ledger date across every uploaded GL, or null when there is none yet */
  ledgerWrittenTo: string | null;
  user: { name: string | null; email: string; role: Role; permissions: Permission[] };
  /**
   * The active company is a single-vertical slice - a team lead's own book.
   * Only the vertical-performance tabs mean anything for them; the statement
   * and analysis tabs are company-only and are dropped from the nav.
   */
  isSlice?: boolean;
  /**
   * A finer, per-person grant on top of everything above: which of the five
   * report tabs backed by user_report_access this person may see. A tab
   * whose href maps to no report code (Balance Sheet, Cash Flow, Budget vs
   * Actual, DuPont, Overview) is unaffected - only the five ever gated this
   * way are filtered, and a group left with nothing in it is dropped too.
   */
  reportAccess: ReportCode[];
}) {
  const pathname = usePathname();
  const allowed = new Set(user.permissions);
  const grantedReports = new Set(reportAccess);
  const reportVisible = (href: string) => {
    const code = HREF_TO_REPORT_CODE[href];
    return !code || grantedReports.has(code);
  };
  // A team lead's slice sees their own P&L, then the vertical-performance tabs.
  // The statement sits under Core Financials, right after Overview.
  const baseGroups = isSlice
    ? [
        { title: "Core Financials", items: [{ href: "/pnl", label: "Profit & Loss" }] },
        ...GROUPS.filter((g) => g.title === "Vertical Performance"),
      ]
    : GROUPS;
  const groups = baseGroups
    .map((g) => ({ ...g, items: g.items.filter((item) => reportVisible(item.href)) }))
    .filter((g) => g.items.length > 0);

  const isActive = (href: string) =>
    href === "/" ? pathname === "/" : pathname.startsWith(href);

  return (
    <>
    <header className="no-print sticky top-0 z-30 border-b border-line bg-surface/95 backdrop-blur">
      {/* On a phone the company picker drops to its own line rather than
          fighting the nav buttons for width. */}
      <div className="mx-auto flex max-w-[1400px] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 sm:px-6">
        <div className="flex min-w-0 flex-1 items-center gap-2.5 sm:flex-none">
          {/*
            The source file is trimmed to the mark itself - the original
            export carried a wide white margin, which at header size shrank
            the wings-and-A to a speck. Sized by height with width left to
            follow the image's own (wide) aspect ratio, rather than forced
            into a square that would squash it.
          */}
          <Image
            src="/logo.jpeg"
            alt="Akshayam"
            width={134}
            height={76}
            className="h-11 w-auto shrink-0 object-contain"
            priority
          />
          <div className="min-w-0">
            {/*
              The brand, not the selected company - which one you are looking
              at is the switcher's job, right beside it. A title that changed
              with every switch was reading as confirmation of the switch
              rather than the firm's own name.
            */}
            <p className="truncate text-[17px] font-semibold uppercase tracking-wide text-ink">
              Akshayam Group
            </p>
            <p className="hidden text-[11px] uppercase tracking-[0.14em] text-ink-faint sm:block">
              Management Reporting
            </p>
          </div>
        </div>
        <div className="order-3 w-full sm:order-none sm:w-auto">
          <EntitySwitcher entities={entities} current={currentSlug} />
        </div>
        {period && periodFyBounds && (
          <div className="order-3 w-full sm:order-none sm:w-auto">
            <PeriodPicker
              current={period}
              currentLabel={periodLabel}
              fyBounds={periodFyBounds}
            />
          </div>
        )}
        {ledgerWrittenTo && (
          <div
            className="order-3 w-full shrink-0 rounded-md border border-navy bg-navy px-2.5 py-1.5 text-[12px] font-medium text-ink-invert sm:order-none sm:w-auto"
            title="The latest transaction date across every uploaded general ledger"
          >
            GL updated till – {dateLabel(ledgerWrittenTo)}
          </div>
        )}
        <nav className="ml-auto flex shrink-0 items-center gap-1">
          {UTILITY.filter((item) => allowed.has(item.needs)).map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className={clsx(
                "rounded-md px-2.5 py-1.5 text-[12px] font-medium transition-colors",
                isActive(item.href)
                  ? "bg-navy text-ink-invert"
                  : "text-ink-muted hover:bg-navy-tint hover:text-navy",
              )}
            >
              {item.label}
            </Link>
          ))}
          <UserMenu name={user.name} email={user.email} role={user.role} />
        </nav>
      </div>

      <div className="scroll-fade overflow-x-auto border-t border-line bg-navy-tint/40">
        <div className="mx-auto flex max-w-[1400px] items-stretch gap-2 px-3 sm:px-5">
          <div className="flex flex-col pr-1">
            <span className="mx-2 my-1 px-2 py-0.5 text-[11px]">&nbsp;</span>
            <div className="flex">
              <Tab item={OVERVIEW} isActive={isActive} />
            </div>
          </div>
          {groups.map((group) => (
            <div key={group.title} className="flex flex-col border-l border-navy-tint-strong pl-2">
              <span className="mx-2 my-1 w-fit whitespace-nowrap rounded bg-navy px-2 py-0.5 text-[11px] font-bold uppercase tracking-[0.1em] text-ink-invert">
                {group.title}
              </span>
              <div className="flex">
                {group.items.map((item) => (
                  <Tab key={item.href} item={item} isActive={isActive} />
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>
    </header>

    <div className="no-print mx-auto max-w-[1400px] px-4 pt-3 sm:px-6">
      <div className="rounded-card border border-navy-tint-strong bg-navy-tint px-4 py-2.5 text-[13px] leading-relaxed text-navy">
        {isSlice ? (
          <>
            <span className="font-semibold">Profit &amp; Loss</span> and{" "}
            <span className="font-semibold">Vertical Performance</span> — the statement, plus
            revenue, receivables, collections and the scorecard, all for your vertical
          </>
        ) : (
          <>
            <span className="font-semibold">Core Financials</span> — what happened (statements)
            <span className="mx-2 text-navy/40">|</span>
            <span className="font-semibold">Financial Planning &amp; Analysis</span> — why and
            how it happened (analysis)
            <span className="mx-2 text-navy/40">|</span>
            <span className="font-semibold">Vertical Performance</span> — where it happened (by
            vertical)
          </>
        )}
      </div>
    </div>
    </>
  );
}

function Tab({
  item,
  isActive,
}: {
  item: { href: string; label: string };
  isActive: (href: string) => boolean;
}) {
  const active = isActive(item.href);
  return (
    <Link
      href={item.href}
      aria-current={active ? "page" : undefined}
      className={clsx(
        "relative whitespace-nowrap px-3 py-2.5 text-[13px] font-medium transition-colors",
        active ? "text-navy" : "text-ink-muted hover:text-ink",
      )}
    >
      {item.label}
      {active && <span className="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-navy" />}
    </Link>
  );
}
