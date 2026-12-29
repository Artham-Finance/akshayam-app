/**
 * Reading Zoho Books over its API (India data centre). Read-only: nothing here writes to Zoho.
 *
 * Set by scripts/zoho-connect.mjs in .env.local:
 *   ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET, ZOHO_REFRESH_TOKEN
 *   ZOHO_ORG_AKSHAYAM, ZOHO_ORG_RBJV   the organization behind each company
 */

const ACCOUNTS = "https://accounts.zoho.in/oauth/v2/token";
const API = "https://www.zohoapis.in/books/v3/";

/** Zoho allows 10 calls at once and 100 a minute for each organization; stay well under both. */
const MAX_PARALLEL = 4;
const ATTEMPTS = 4;
const TIMEOUT_MS = 90_000;

export type Json = Record<string, unknown>;

export function zohoConfigured(): boolean {
  return !!(
    process.env.ZOHO_CLIENT_ID &&
    process.env.ZOHO_CLIENT_SECRET &&
    process.env.ZOHO_REFRESH_TOKEN &&
    process.env.ZOHO_ORG_AKSHAYAM &&
    process.env.ZOHO_ORG_RBJV
  );
}

/** The Zoho organization behind a company, or null for one that has none. */
export function zohoOrg(slug: string): string | null {
  if (slug === "akshayam") return process.env.ZOHO_ORG_AKSHAYAM ?? null;
  if (slug === "rbjv") return process.env.ZOHO_ORG_RBJV ?? null;
  return null;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class ZohoClient {
  private token: Promise<string> | null = null;
  private active = 0;
  private queue: (() => void)[] = [];

  constructor(private readonly org: string) {}

  private async newToken(): Promise<string> {
    const res = await fetch(ACCOUNTS, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: process.env.ZOHO_CLIENT_ID ?? "",
        client_secret: process.env.ZOHO_CLIENT_SECRET ?? "",
        refresh_token: process.env.ZOHO_REFRESH_TOKEN ?? "",
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string };
    if (!body.access_token) {
      throw new Error(
        `Zoho refused the sign-in (${body.error ?? `HTTP ${res.status}`}). ` +
          "The login behind it may have been removed or its access revoked; run scripts/zoho-connect.mjs again.",
      );
    }
    return body.access_token;
  }

  private async slot<T>(work: () => Promise<T>): Promise<T> {
    if (this.active >= MAX_PARALLEL) await new Promise<void>((resolve) => this.queue.push(resolve));
    else this.active++;
    try {
      return await work();
    } finally {
      // Hand the slot straight to the next in line, or give it back.
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }

  async get(path: string, params: Record<string, string>): Promise<Json> {
    return this.slot(async () => {
      const url = `${API}${path}?${new URLSearchParams({ ...params, organization_id: this.org })}`;
      let last = "";
      for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        this.token ??= this.newToken();
        const using = this.token;
        let token: string;
        try {
          token = await using;
        } catch (err) {
          if (this.token === using) this.token = null;
          throw err;
        }
        let res: Response;
        try {
          res = await fetch(url, {
            headers: { Authorization: `Zoho-oauthtoken ${token}` },
            cache: "no-store",
            signal: AbortSignal.timeout(TIMEOUT_MS),
          });
        } catch (err) {
          last = err instanceof Error ? err.message : String(err);
          await wait(attempt * 3_000);
          continue;
        }
        const body = (await res.json().catch(() => null)) as Json | null;
        if (res.ok && body && body.code === 0) return body;
        last = String(body?.message ?? `HTTP ${res.status}`);
        if (res.status === 401) {
          if (this.token === using) this.token = null; // expired: sign in again
          continue;
        }
        if (res.status === 429) {
          await wait(attempt * 20_000);
          continue;
        }
        if (res.status >= 500 || res.ok) {
          await wait(attempt * 3_000);
          continue;
        }
        break; // any other refusal will not change by asking again
      }
      throw new Error(`Zoho did not return ${path}: ${last}`);
    });
  }
}
