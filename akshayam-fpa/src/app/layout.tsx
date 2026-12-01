import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { FrozenHeaders } from "@/components/FrozenHeaders";
import { TableDownloads } from "@/components/TableDownloads";
import { Nav } from "@/components/Nav";
import { getCurrentUser } from "@/lib/auth/dal";
import { fyBounds } from "@/lib/period";
import type { PeriodCookie } from "@/lib/period-presets";
import {
  getReportingPeriod,
  ledgerWrittenTo,
  readReportingPeriodCookie,
} from "@/lib/reporting-period";
import "./globals.css";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  title: "Group Management Reporting",
  description: "Monthly financial statements, revenue, receivables and collections.",
};

export const viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#1e3a5f",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // The entity list is read at render time, but a missing database should not
  // blank the whole app - the setup page needs to stay reachable.
  let entities: { slug: string; name: string }[] = [];
  let currentSlug = "";
  let period: PeriodCookie | null = null;
  let periodLabel = "";
  let periodFyBounds: { start: string; end: string } | null = null;
  let isSlice = false;
  let writtenTo: string | null = null;

  const user = await getCurrentUser();

  if (user) {
    try {
      const { getEntity, listEntities, getAvailableFinancialYears } = await import(
        "@/lib/entity"
      );
      const [entity, all] = await Promise.all([getEntity(), listEntities()]);
      currentSlug = entity.slug;
      isSlice = entity.verticalIds !== null;
      entities = all.map((e) => ({ slug: e.slug, name: e.name }));

      // The global reporting period, resolved once here and read on every tab.
      const years = await getAvailableFinancialYears(entity.memberIds);
      const [cookie, resolved] = await Promise.all([
        readReportingPeriodCookie(),
        getReportingPeriod(entity, years),
      ]);
      period = cookie;
      periodLabel = resolved.shortLabel;
      periodFyBounds = fyBounds(resolved.fyStartYear, entity.fy_start_month);
      // How current the ledger is - said once in the header, rather than
      // repeated (and occasionally omitted) on every page's own subtitle.
      writtenTo = await ledgerWrittenTo(entity.memberIds, resolved.fyStartYear);
    } catch {
      // Database not reachable yet, or this user has been granted no company.
      // Either way the shell still renders; the page below says what is wrong.
    }
  }

  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <body className="flex min-h-full flex-col bg-paper text-ink">
        {/* Signed out, there is nothing to navigate and no company to name, so
            the login page gets the window to itself. */}
        {user && (
          <Nav
            entities={entities}
            currentSlug={currentSlug}
            period={period}
            periodLabel={periodLabel}
            periodFyBounds={periodFyBounds}
            ledgerWrittenTo={writtenTo}
            isSlice={isSlice}
            reportAccess={user.reportAccess}
            user={{
              name: user.name,
              email: user.email,
              role: user.role,
              permissions: user.permissions,
            }}
          />
        )}
        <main className="mx-auto w-full max-w-[1400px] flex-1 px-4 py-6 sm:px-6 sm:py-8">
          {children}
        </main>
        <FrozenHeaders />
        {user?.permissions.includes("reports.export") && <TableDownloads />}
        <footer className="no-print border-t border-line px-4 py-4 text-[11px] text-ink-faint sm:px-6">
          <div className="mx-auto max-w-[1400px]">
            Figures are in Indian rupees unless stated otherwise. Prepared from the
            client&rsquo;s Zoho Books records.
          </div>
        </footer>
      </body>
    </html>
  );
}
