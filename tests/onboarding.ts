import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";
import { fundTestWallet } from "./faucet.ts";

const site = process.env.LESSONFARE_TEST_URL ?? "https://lessonfare.geiser.cloud";
const total = Number(process.env.LESSONFARE_OPENINGS ?? "20");
const parallel = Number(process.env.LESSONFARE_OPENINGS_PARALLEL ?? "5");
if (!Number.isInteger(total) || total < 1 || !Number.isInteger(parallel) || parallel < 1 || parallel > 5) {
  throw new Error("Choose a positive opening count and a batch size from one to five.");
}
const ingress = process.env.LESSONFARE_TEST_INGRESS;
const args = ingress ? [
  "--host-resolver-rules=MAP " + new URL(site).hostname + " " + ingress + ", MAP fiber-hub.geiser.cloud " + ingress,
] : [];
const prefund = process.env.LESSONFARE_PREFUND_TEST_WALLETS === "1";
const browser = await chromium.launch({ args });
const directory = "test-results/onboarding";
await mkdir(directory, { recursive: true });

async function openAccount(index: number) {
  const start = Date.now();
  const phases: { phase: string; ms: number }[] = [];
  const context = await browser.newContext();
  const page = await context.newPage();
  let readyMs: number | null = null;
  let close: string | null = null;
  let failure: string | null = null;
  let progress: string | null = null;
  try {
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
      protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal", hasResidentKey: true,
      hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true,
    } });
    page.on("response", async response => {
      if (new URL(response.url()).pathname !== "/api/channel") return;
      const ms = Date.now() - start;
      const result = await response.json().catch(() => null);
      const phase = result?.phase ?? result?.code ?? String(response.status());
      if (phases.at(-1)?.phase !== phase) phases.push({ phase, ms });
    });
    if (prefund) {
      const funding = page.waitForResponse(response => response.url() === site + "/api/session" &&
        response.request().method() === "POST" && response.ok(), { timeout: 90_000 }).then(async response => {
        const { wallet } = await response.json();
        await fundTestWallet(wallet);
      });
      void funding.catch(() => undefined);
      await page.route("**/api/channel", async route => {
        await funding;
        await route.continue();
      });
    }
    await page.goto(site + "/teach");
    await page.getByLabel("Display name").fill("Account opening check");
    await page.getByLabel("Languages").fill("English");
    await page.getByRole("button", { name: "Create with passkey" }).click();
    await page.getByText("Your payment account is ready.", { exact: true }).waitFor({ timeout: 240_000 });
    readyMs = Date.now() - start;
    console.log("Account opened", index, readyMs, JSON.stringify(phases));
    await page.getByRole("button", { name: "View earnings and cash out" }).click();
    page.once("dialog", dialog => void dialog.accept());
    await page.getByRole("button", { name: "Cash out to your passkey account" }).click({ timeout: 40_000 });
    close = await page.getByRole("link", { name: "Track settlement" }).getAttribute("href", { timeout: 35_000 });
  } catch (error) {
    failure = (error instanceof Error ? error.message : String(error)).split("\n")[0];
    progress = await page.locator("#progress").textContent({ timeout: 2_000 }).catch(() => null);
    console.error("Account check", index, failure, progress, JSON.stringify(phases));
  } finally {
    await context.close();
  }
  return { index, readyMs, phases, close, failure, progress };
}

const rows: Awaited<ReturnType<typeof openAccount>>[] = [];
try {
  for (let index = 0; index < total; index += parallel) {
    const batch = Array.from({ length: Math.min(parallel, total - index) }, async (_, offset) => {
      await sleep(offset * 8_000);
      return openAccount(index + offset + 1);
    });
    rows.push(...await Promise.all(batch));
    await writeFile(directory + "/openings.json", JSON.stringify(rows, null, 2) + "\n");
  }
} finally {
  await browser.close();
}
if (rows.some(row => row.readyMs === null)) process.exitCode = 1;
