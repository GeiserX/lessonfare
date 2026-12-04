import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { chromium, type Page } from "playwright";
import { isolatedStudent } from "./isolated-student.ts";

const site = process.env.LESSONFARE_TEST_URL ?? "https://lessonfare.geiser.cloud";
const directory = process.env.LESSONFARE_TEST_OUTPUT ?? "test-results/demo";
const ingress = process.env.LESSONFARE_TEST_INGRESS;
const hubHost = process.env.LESSONFARE_TEST_HUB;
const tutorKey = process.env.LESSONFARE_TEST_TUTOR_KEY;
const drops = Number(process.env.LESSONFARE_DROPS ?? "0");
if (!Number.isInteger(drops) || drops < 0 || drops > 20 || (drops && !ingress)) {
  throw new Error("Choose 0 to 20 drops and set LESSONFARE_TEST_INGRESS for network cuts.");
}
await mkdir(directory, { recursive: true });
const isolated = drops && ingress ? await isolatedStudent(ingress, site) : null;
const args = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"];
if (ingress) args.push("--host-resolver-rules=MAP " + new URL(site).hostname + " " + ingress +
  ", MAP fiber-hub.geiser.cloud " + ingress);
const browser = isolated?.browser ?? await chromium.launch({ args });
const context = await browser.newContext({ permissions: ["camera", "microphone"] });
const page = await context.newPage();
const cdp = await context.newCDPSession(page);
await cdp.send("WebAuthn.enable");
await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
  protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal",
  hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true,
  automaticPresenceSimulation: true,
} });
await page.addInitScript(() => {
  const Peer = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends Peer {
    constructor(configuration?: RTCConfiguration) {
      super(configuration);
      Object.defineProperty(window, "lessonFareTestPeer", { value: this, configurable: true });
    }
  };
});
page.on("pageerror", error => console.warn(error.message));
page.on("console", entry => {
  if (entry.text().startsWith("Payment retry")) console.warn(entry.text());
});
let pubkey = "";
page.on("request", request => {
  if (request.url() === site + "/api/session" && request.method() === "POST") {
    pubkey = request.postDataJSON().pubkey;
  }
});

async function meter(page: Page, target: string, timeout = 30_000) {
  await page.waitForFunction(value => document.querySelector("#call-status")?.textContent === value,
    target, { timeout });
}

function inboundVideo(page: Page) {
  return page.evaluate(async () => {
    const peer = (window as unknown as { lessonFareTestPeer: RTCPeerConnection }).lessonFareTestPeer;
    let bytes = 0;
    (await peer.getStats()).forEach(record => {
      if (record.type === "inbound-rtp" && record.kind === "video") bytes += record.bytesReceived;
    });
    return bytes;
  });
}

async function channelStates() {
  if (!hubHost) return undefined;
  const { stdout } = await promisify(execFile)("ssh", ["-o", "BatchMode=yes", hubHost, "docker", "exec", "fiber-hub",
    "fnn-cli", "--raw-data", "-o", "json", "channel", "list_channels", "--include-closed", "true"], { timeout: 8_000 });
  const { channels } = JSON.parse(stdout) as { channels: {
    pubkey: string; channel_id: string; state: { state_name: string; state_flags?: string }; is_public: boolean;
  }[] };
  return channels.filter(channel => channel.pubkey === pubkey || channel.pubkey === tutorKey)
    .map(({ pubkey, channel_id, state, is_public }) => ({ pubkey, channel_id, state, is_public }));
}

async function openTutorCard() {
  await page.getByRole("link", { name: "Try a demo lesson" }).click();
  const heading = page.getByRole("heading", { name: "LessonFare demo tutor", exact: true });
  const deadline = Date.now() + 90_000;
  while (!await heading.isVisible() && Date.now() < deadline) {
    const again = page.getByRole("button", { name: "Check again", exact: true });
    if (await again.isVisible()) await again.click();
    await sleep(2_000);
  }
  await heading.waitFor({ timeout: 5_000 });
}

try {
  await page.goto(site, { waitUntil: "domcontentloaded" }).catch(async error => {
    if (!await page.getByRole("link", { name: "Try a demo lesson" }).isVisible().catch(() => false)) throw error;
  });
  await page.screenshot({ path: directory + "/landing.png" });
  await openTutorCard();
  await page.getByLabel("Your display name").fill("Ada");
  const started = Date.now();
  await page.getByRole("button", { name: "Continue with passkey" }).click();
  await page.locator("#account-progress").waitFor();
  await page.screenshot({ path: directory + "/account-setup.png" });
  await page.getByRole("button", { name: /^(Get 10 test CKB and request lesson|Request lesson)$/i }).click({ timeout: 210_000 });
  await meter(page, "Payments live", 60_000);
  console.log("One-browser demo reached first payment", { elapsedMs: Date.now() - started, pubkey });
  const video = page.locator("#remote-video");
  await video.evaluate(element => {
    if (!(element instanceof HTMLVideoElement)) throw new Error("Tutor video element is missing");
  });
  await page.waitForFunction(() => {
    const video = document.querySelector<HTMLVideoElement>("#remote-video");
    return Boolean(video?.videoWidth && video.readyState >= 2);
  }, undefined, { timeout: 20_000 });
  await page.screenshot({ path: directory + "/call.png" });

  const cadence = await page.evaluate(async () => {
    const clock = document.querySelector("#paid-time")!;
    const status = document.querySelector("#call-status")!;
    const payments: { seconds: number; at: number }[] = [];
    const interruptions: string[] = [];
    const durations = new MutationObserver(() => {
      const [min, sec] = clock.textContent!.split(":").map(Number);
      const seconds = min * 60 + sec;
      if (payments.at(-1)?.seconds !== seconds) payments.push({ seconds, at: performance.now() });
    });
    const states = new MutationObserver(() => {
      if (status.textContent !== "Payments live") interruptions.push(status.textContent!);
    });
    durations.observe(clock, { childList: true });
    states.observe(status, { childList: true });
    await new Promise<void>(resolve => {
      const until = performance.now() + 45_000;
      const interval = setInterval(() => {
        if (payments.length < 7 && performance.now() < until) return;
        clearInterval(interval);
        resolve();
      }, 100);
    });
    durations.disconnect();
    states.disconnect();
    const first = payments[0];
    const last = payments.at(-1);
    const paidToWall = first && last && last.at > first.at
      ? (last.seconds - first.seconds) * 1_000 / (last.at - first.at) : 0;
    return { payments, interruptions, paidToWall };
  });
  console.log("One-browser steady cadence", JSON.stringify(cadence));
  await writeFile(directory + "/cadence.json", JSON.stringify({ ...cadence, pubkey }, null, 2) + "\n");
  if (cadence.paidToWall < .98 || cadence.interruptions.length) {
    if (process.env.LESSONFARE_CADENCE_REQUIRED !== "0") throw new Error("Steady lesson payments fell behind.");
    console.warn("Cadence missed its target. Continuing to test network recovery separately.");
  }

  const outages = [];
  for (let index = 0; isolated && index < drops; index++) {
    const durationMs = [5_000, 15_000, 30_000][index % 3];
    const beforeCut = await inboundVideo(page);
    if (!beforeCut) throw new Error("The tutor video did not reach the student before the cut.");
    const beforeStates = await channelStates();
    const cutAt = Date.now();
    await isolated.cut();
    try {
      await meter(page, "Connection lost. Payments paused.", 8_000);
      const pausedAfterMs = Date.now() - cutAt;
      const whileCut = await inboundVideo(page);
      if (!index) await page.screenshot({ path: directory + "/connection-lost.png" });
      await sleep(Math.max(0, durationMs - (Date.now() - cutAt)));
      const afterCut = await inboundVideo(page);
      const videoBytesDuringCut = afterCut - whileCut;
      if (videoBytesDuringCut !== 0) throw new Error("The test still received video while the network was detached.");
      const restoredAt = Date.now();
      await isolated.restore();
      const lastPaid = await page.locator("#paid-time").textContent();
      await meter(page, "Payments live", 65_000);
      await page.waitForFunction(async previous => {
        const peer = (window as unknown as { lessonFareTestPeer: RTCPeerConnection }).lessonFareTestPeer;
        let bytes = 0;
        (await peer.getStats()).forEach(record => {
          if (record.type === "inbound-rtp" && record.kind === "video") bytes += record.bytesReceived;
        });
        return bytes > previous;
      }, afterCut, { timeout: 15_000 });
      const resumedAfterMs = Date.now() - restoredAt;
      await page.waitForFunction(previous => document.querySelector("#paid-time")?.textContent !== previous,
        lastPaid, { timeout: 45_000 });
      const afterStates = await channelStates();
      const result = { durationMs, pausedAfterMs, resumedAfterMs, firstPaymentAfterMs: Date.now() - restoredAt,
        videoBytesDuringCut, beforeStates, afterStates };
      outages.push(result);
      await writeFile(directory + "/network-cuts.json", JSON.stringify({ pubkey, outages }, null, 2) + "\n");
      console.log("Isolated network restored", JSON.stringify(result));
    } finally {
      await isolated.restore();
    }
  }
  await page.getByRole("button", { name: "End lesson" }).click();
  await page.waitForURL("**/r/*");
  await page.locator(".receipt").waitFor();
  await page.screenshot({ path: directory + "/receipt.png" });
  console.log("One-browser demo receipt", page.url());
  await writeFile(directory + "/receipt.json", JSON.stringify({ url: page.url(), pubkey }, null, 2) + "\n");
  if (process.env.LESSONFARE_WARM_REPEAT === "1") {
    await page.getByRole("link", { name: "Back to LessonFare" }).click();
    await openTutorCard();
    await page.getByLabel("Your display name").fill("Ada");
    const warmStarted = Date.now();
    await page.getByRole("button", { name: "Continue with passkey" }).click();
    const request = page.getByRole("button", { name: /^(Get 10 test CKB and request lesson|Request lesson)$/i });
    await request.click({ timeout: 60_000 });
    const retryDeadline = Date.now() + 20_000;
    while (await request.isVisible() && Date.now() < retryDeadline) {
      await sleep(1_500);
      if (await request.isVisible() && await request.isEnabled()) await request.click();
    }
    await meter(page, "Payments live", 45_000);
    const elapsedMs = Date.now() - warmStarted;
    console.log("Returning student reached first payment", { elapsedMs });
    await writeFile(directory + "/returning.json", JSON.stringify({ elapsedMs }, null, 2) + "\n");
    await page.getByRole("button", { name: "End lesson" }).click();
    await page.waitForURL("**/r/*");
  }
} catch (error) {
  console.log("One-browser demo state", await page.locator("main").innerText({ timeout: 2_000 }).catch(() => ""));
  await page.screenshot({ path: directory + "/failed.png" }).catch(() => undefined);
  const end = page.getByRole("button", { name: "End lesson" });
  if (await end.isVisible().catch(() => false)) {
    await end.click({ timeout: 3_000 }).catch(() => undefined);
    await page.waitForURL("**/r/*", { timeout: 3_000 }).catch(() => undefined);
  }
  throw error;
} finally {
  if (isolated) await isolated.close();
  else await browser.close();
}
