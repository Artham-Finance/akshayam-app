/**
 * One-time Zoho Books connection.
 *
 *   node scripts/zoho-connect.mjs
 *
 * Asks for the Self Client's ID, secret and a freshly generated code, swaps the
 * code for a long-lived refresh token, checks both companies can be reached,
 * and saves the keys in .env.local. Nothing secret is printed.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";

const ENV_FILE = new URL("../.env.local", import.meta.url);
const ORGS = {
  ZOHO_ORG_AKSHAYAM: "60019824431",
  ZOHO_ORG_RBJV: "60020472596",
};

let hidden = false;
const output = new Writable({
  write(chunk, _enc, done) {
    if (!hidden) process.stdout.write(chunk);
    done();
  },
});
const rl = createInterface({ input: process.stdin, output, terminal: true });

function ask(label) {
  return new Promise((resolve) => {
    process.stdout.write(`${label} (hidden as you paste): `);
    hidden = true;
    rl.question("", (answer) => {
      hidden = false;
      process.stdout.write("\n");
      resolve(answer.trim());
    });
  });
}

async function main() {
  if (!process.stdin.isTTY) throw new Error("Run this in your own terminal window: it needs to ask for the keys.");

  const clientId = await ask("Client ID");
  const clientSecret = await ask("Client Secret");
  const code = await ask("Generated code");
  if (!clientId || !clientSecret || !code) throw new Error("All three values are needed.");

  const tokenRes = await fetch("https://accounts.zoho.in/oauth/v2/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      client_secret: clientSecret,
      code,
    }),
  });
  const token = await tokenRes.json().catch(() => ({}));
  if (!token.access_token || !token.refresh_token) {
    throw new Error(
      `Zoho did not accept the keys (${token.error ?? `HTTP ${tokenRes.status}`}). ` +
        "The code works once and expires quickly: generate a new one and run this again.",
    );
  }

  // Saved before the checks, because the code cannot be used a second time.
  const values = {
    ZOHO_CLIENT_ID: clientId,
    ZOHO_CLIENT_SECRET: clientSecret,
    ZOHO_REFRESH_TOKEN: token.refresh_token,
    ...ORGS,
  };
  const old = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : "";
  const kept = old.split("\n").filter((line) => !Object.keys(values).some((k) => line.startsWith(`${k}=`)));
  while (kept.length && kept.at(-1) === "") kept.pop();
  const added = Object.entries(values).map(([k, v]) => `${k}=${v}`);
  writeFileSync(ENV_FILE, [...kept, ...added, ""].join("\n"), { mode: 0o600 });
  chmodSync(ENV_FILE, 0o600);
  console.log("Saved to .env.local.");

  for (const [name, id] of Object.entries(ORGS)) {
    const res = await fetch(
      `https://www.zohoapis.in/books/v3/invoices?organization_id=${id}&per_page=1`,
      { headers: { Authorization: `Zoho-oauthtoken ${token.access_token}` } },
    );
    const body = await res.json().catch(() => ({}));
    const ok = res.ok && body.code === 0;
    console.log(`${name}: ${ok ? "connected" : `FAILED - ${body.message ?? `HTTP ${res.status}`}`}`);
    if (!ok) process.exitCode = 1;
  }
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => rl.close());
