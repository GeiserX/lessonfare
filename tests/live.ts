import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, type BrowserContext, type Page } from "playwright";
import { transport } from "./transport.ts";
import { fundTestWallet } from "./faucet.ts";
import { isolatedStudent } from "./isolated-student.ts";

const site = process.env.LESSONFARE_TEST_URL ?? "https://lessonfare.geiser.cloud";
const directory = "test-results/live";
const fixtureFolder = process.env.LESSONFARE_FIXTURE_DIR;
const recordDir = process.env.LESSONFARE_RECORD_DIR;
const cutEvidence = process.env.LESSONFARE_CUT_EVIDENCE;
const withdrawTest = process.env.LESSONFARE_TEST_WITHDRAWAL === "1";
const captureStarted = Date.now();
const moments: Record<string, number> = {};
function mark(event: string) { moments[event] = Date.now() - captureStarted; }
async function recordBeat(event: string, ms: number) {
  if (!recordDir) return;
  mark(event);
  await sleep(ms);
}
const holdOnFailure = process.env.LESSONFARE_HOLD_ON_FAILURE === "1";
type VirtualCredential = {
  credentialId: string;
  isResidentCredential: boolean;
  rpId?: string;
  privateKey: string;
  userHandle?: string;
  signCount: number;
};
type SavedBrowser = {
  storage: Awaited<ReturnType<BrowserContext["storageState"]>>;
  credentials: VirtualCredential[];
};
const saveBrowserFixtures: (() => Promise<void>)[] = [];
const proxyHosts = [new URL(site).hostname, "fiber-hub.geiser.cloud", "testnet.ckbapp.dev", "testnet.ckb.dev"];
const ingress = process.env.LESSONFARE_TEST_INGRESS;
const overrides = ingress ? { [proxyHosts[0]]: ingress, [proxyHosts[1]]: ingress } : {};
const tutorTransport = await transport(proxyHosts, overrides);
const studentTransport = await transport(proxyHosts, overrides);
const drops = Number(process.env.LESSONFARE_DROPS ?? "1");
const isolatedRole = process.env.LESSONFARE_ISOLATED_TUTOR === "1" ? "tutor"
  : process.env.LESSONFARE_ISOLATED_STUDENT === "1" ? "student" : null;
const fullCut = isolatedRole !== null;
if (fullCut && (!ingress || drops !== 1)) throw new Error("Specify ingress and one drop for the isolated recording.");
if (!Number.isInteger(drops) || drops < 0 || drops > 20) throw new Error("Choose 0 to 20 outages");
const launchOptions = {
  args: [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--autoplay-policy=no-user-gesture-required",
  ],
};
if (ingress) {
  launchOptions.args.push("--host-resolver-rules=MAP " + proxyHosts[0] + " " + ingress +
    ", MAP " + proxyHosts[1] + " " + ingress);
}
const launched = holdOnFailure ? await chromium.launchServer({ host: "127.0.0.1", ...launchOptions }) : null;
const browser = launched ? await chromium.connect(launched.wsEndpoint()) : await chromium.launch(launchOptions);
const isolated = fullCut ? await isolatedStudent(ingress!, site) : null;

async function open(role: "tutor" | "student", proxy: Awaited<ReturnType<typeof transport>>): Promise<{
  context: BrowserContext;
  page: Page;
  preFunding?: Promise<void>;
}> {
  const statePath = fixtureFolder ? join(fixtureFolder, role + ".json") : undefined;
  const stateText = statePath ? await readFile(statePath, "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
    return "";
  }) : "";
  const saved = stateText ? JSON.parse(stateText) as SavedBrowser : undefined;
  const driver = role === isolatedRole && isolated ? isolated.browser : browser;
  const context = await driver.newContext({
    storageState: saved?.storage,
    permissions: ["camera", "microphone"],
    proxy: drops && !fullCut ? { server: proxy.url } : undefined,
    ...(recordDir ? { viewport: { width: 1040, height: 780 }, recordVideo: {
      dir: join(recordDir, role), size: { width: 1040, height: 780 },
    } } : {}),
  });
  const page = await context.newPage();
  mark(role + "Capture");
  if (recordDir) await page.addInitScript(({ origin, role }) => {
    if (location.origin !== origin) return;
    const getMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async options => {
      const stream = await getMedia({ audio: options?.audio, video: false });
      if (!options?.video) return stream;
      const canvas = document.createElement("canvas");
      canvas.width = 960;
      canvas.height = 540;
      const drawing = canvas.getContext("2d")!;
      const track = canvas.captureStream(12).getVideoTracks()[0];
      stream.addTrack(track);
      const started = Date.now();
      const paint = () => {
        if (track.readyState !== "live") return;
        drawing.fillStyle = role === "tutor" ? "#282d21" : "#242c2e";
        drawing.fillRect(0, 0, 960, 540);
        drawing.fillStyle = "#dbefac";
        drawing.font = "bold 64px system-ui";
        drawing.fillText(role === "tutor" ? "Mira" : "Ada", 68, 206);
        drawing.fillStyle = "#f7f4e8";
        drawing.font = "36px system-ui";
        drawing.fillText(role === "tutor" ? "English conversation" : "Conversation practice", 68, 280);
        drawing.font = "24px system-ui";
        drawing.fillText("Synthetic camera", 68, 438);
        drawing.fillText(Math.floor((Date.now() - started) / 1_000) + " s", 792, 438);
        setTimeout(paint, 125);
      };
      paint();
      return stream;
    };
  }, { origin: site, role });
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2",
    ctap2Version: "ctap2_1",
    transport: "internal",
    hasResidentKey: true,
    hasUserVerification: true,
    isUserVerified: true,
    hasPrf: true,
    automaticPresenceSimulation: true,
  } });
  for (const credential of saved?.credentials ?? []) {
    await cdp.send("WebAuthn.addCredential", { authenticatorId, credential });
  }
  if (statePath && fixtureFolder) {
    saveBrowserFixtures.push(async () => {
      const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
      if (!credentials.length) return;
      await mkdir(fixtureFolder, { recursive: true, mode: 0o700 });
      const storage = await context.storageState({ indexedDB: true });
      // Keep virtual test credentials on this test machine with owner-only access.
      await writeFile(statePath, JSON.stringify({ credentials, storage }), { mode: 0o600 });
    });
  }
  page.on("pageerror", error => console.error(error.message));
  const diagnostics = new Set<string>();
  page.on("console", message => {
    const value = message.text();
    if (value.startsWith("Payment retry") && !diagnostics.has(value)) {
      diagnostics.add(value);
      console.warn(value.slice(0, 600));
    }
  });
  let preFunding: Promise<void> | undefined;
  if (process.env.LESSONFARE_PREFUND_TEST_WALLETS === "1") {
    preFunding = page.waitForResponse(response =>
      response.url() === site + "/api/session" && response.request().method() === "POST" && response.ok(),
    { timeout: 90_000 }).then(async response => {
      const { wallet } = await response.json();
      const hash = await fundTestWallet(wallet);
      console.log("fixture funding committed", hash);
    });
    void preFunding.catch(() => undefined);
    await page.route("**/api/channel", async route => {
      await preFunding;
      await route.continue();
    });
  }
  page.on("response", response => {
    const url = new URL(response.url());
    if (url.origin === site && url.pathname.startsWith("/api/") && response.status() >= 400) {
      console.warn(url.pathname, response.status());
    }
  });
  return { context, page, preFunding };
}

async function awaitText(page: Page, selector: string, expected: string, timeout = 30_000) {
  await page.waitForFunction(({ selector, expected }) =>
    (document.querySelector(selector)?.textContent ?? "").includes(expected), { selector, expected }, { timeout });
}

async function waitForCommit(url: string) {
  const hash = new URL(url).pathname.split("/").at(-1);
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const response = await fetch("https://testnet.ckb.dev/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "get_transaction", params: [hash] }),
      signal: AbortSignal.timeout(5_000),
    }).then(result => result.json(), () => null);
    if (response?.result?.tx_status?.status === "committed") return;
    if (response?.result?.tx_status?.status === "rejected") throw new Error("Testnet transaction rejected: " + hash);
    await sleep(3_000);
  }
  throw new Error("Testnet transaction did not commit: " + hash);
}

async function waitForRehearsal(path: string) {
  const deadline = Date.now() + 20 * 60_000;
  while (Date.now() < deadline) {
    const evidence = await readFile(path, "utf8").then(text => JSON.parse(text)).catch(() => null);
    if (evidence?.outages?.length >= 20 && evidence.outages.every(
      (cut: { videoBytesDuringCut: number }) => cut.videoBytesDuringCut === 0,
    )) return;
    await sleep(5_000);
  }
  throw new Error("The 20-cut network rehearsal did not finish in time for the recording.");
}

async function cashOut(page: Page, recipient?: string) {
  await page.goto(site + "/teach");
  await page.getByRole("button", { name: "I already have a tutor page" }).click();
  await page.getByRole("button", { name: "View earnings and cash out" }).click({ timeout: 45_000 });
  await page.getByRole("button", { name: "Cash out to your passkey account" }).waitFor();
  await recordBeat("earnings", 6_000);
  page.once("dialog", dialog => void dialog.accept());
  await page.getByRole("button", { name: "Cash out to your passkey account" }).click({ timeout: 45_000 });
  const settlement = page.getByRole("link", { name: "Track settlement" });
  await settlement.waitFor({ timeout: 190_000 });
  mark("cashOut");
  if (recordDir) await page.screenshot({ path: join(recordDir, "cash-out.png") });
  const closeURL = (await settlement.getAttribute("href"))!;
  console.log("cash-out", closeURL);
  if (recordDir) {
    await sleep(4_000);
    await waitForCommit(closeURL);
    const [explorer] = await Promise.all([
      page.context().waitForEvent("page"),
      settlement.click(),
    ]);
    mark("explorerCapture");
    await explorer.waitForLoadState("domcontentloaded");
    await explorer.getByText("Transaction", { exact: true }).first().waitFor({ timeout: 25_000 });
    await recordBeat("explorer", 11_000);
    await explorer.screenshot({ path: join(recordDir, "explorer.png") });
    await explorer.close();
  }
  if (!recipient) return;
  await waitForCommit(closeURL);
  await page.getByRole("button", { name: "Back to your tutor page" }).click();
  await page.getByRole("button", { name: "View earnings and cash out" }).click();
  await page.getByText("Send settled CKB to another address").click();
  await page.getByLabel("Recipient’s testnet address").fill(recipient);
  await page.getByLabel("Send all settled CKB after the network fee").check();
  page.once("dialog", dialog => void dialog.accept());
  await page.getByRole("button", { name: "Send test CKB" }).click();
  const transfer = page.getByRole("link", { name: "Track transfer" });
  await transfer.waitFor({ timeout: 35_000 });
  const transferURL = (await transfer.getAttribute("href"))!;
  await waitForCommit(transferURL);
  console.log("withdrawal committed", transferURL);
}

try {
  await mkdir(directory, { recursive: true });
  const tutor = await open("tutor", tutorTransport);
  await tutor.page.goto(site);
  if (recordDir) await tutor.page.screenshot({ path: join(recordDir, "landing.png") });
  await recordBeat("landing", 6_000);
  if (!await tutor.page.evaluate(() => crossOriginIsolated)) throw new Error("Cross-origin isolation is disabled");
  await tutor.page.getByRole("link", { name: "I teach" }).click();
  await tutor.page.getByLabel("Display name").fill(recordDir ? "Mira" : "Lessons with Mira");
  await tutor.page.getByLabel("Languages").fill("English");
  if (recordDir) {
    await tutor.page.getByLabel("Rate per minute in test CKB").fill(".20");
    await tutor.page.getByLabel("Free first minutes").fill("1");
    await tutor.page.screenshot({ path: join(recordDir, "tutor-setup.png") });
    await recordBeat("tutorForm", 9_000);
  }
  await tutor.page.getByRole("button", { name: "Create with passkey" }).click();
  await tutor.page.locator("#share-link").waitFor({ timeout: 45_000 });
  const link = await tutor.page.locator("#share-link").inputValue();
  console.log("tutor link created", link);
  if (recordDir) {
    await tutor.page.screenshot({ path: join(recordDir, "tutor-link.png") });
    await writeFile(join(recordDir, "lesson-link.txt"), link + "\n");
    await tutor.page.getByRole("button", { name: "Copy link" }).click();
    await recordBeat("tutorLink", 8_000);
  }
  await tutor.preFunding;
  await tutor.page.getByRole("checkbox", { name: "I'm available now" }).check();
  await awaitText(tutor.page, "#progress", "available for a lesson", 190_000);
  console.log("tutor account ready");

  if (process.env.LESSONFARE_CASH_OUT_ONLY === "1") {
    await cashOut(tutor.page, process.env.LESSONFARE_TEST_WITHDRAW_TO);
    await tutor.page.screenshot({ path: directory + "/cash-out.png" });
  } else {
    const student = await open("student", studentTransport);
    const studentAddress = withdrawTest ? student.page.waitForResponse(response =>
      response.url() === site + "/api/session" && response.request().method() === "POST" && response.ok(),
    { timeout: 90_000 }).then(response => response.json()).then(data => data.wallet as string) : null;
    void studentAddress?.catch(() => undefined);
    await student.page.goto(link);
    await student.page.getByLabel("Your display name").fill("Ada");
    await recordBeat("studentCard", 8_000);
    await student.page.getByRole("button", { name: "Continue with passkey" }).click();
    if (recordDir) {
      await student.page.locator("#account-progress").waitFor({ timeout: 40_000 });
      await student.page.screenshot({ path: join(recordDir, "student-setup.png") });
      mark("studentSetup");
    }
    if (student.preFunding) {
      await student.preFunding;
      await student.page.reload();
      await student.page.getByLabel("Your display name").fill("Ada");
      await student.page.getByRole("button", { name: "Continue with passkey" }).click();
    }
    const request = student.page.getByRole("button", { name: /^(Get 10 test CKB and request lesson|Request lesson)$/i });
    await request.waitFor({ timeout: 190_000 });
    await recordBeat("studentReady", 5_000);
    await request.click({ timeout: 15_000 });
    await tutor.page.getByRole("button", { name: "Accept lesson" }).click({ timeout: 35_000 });
    console.log("lesson accepted");
    if (recordDir) {
      await awaitText(tutor.page, "#call-status", "Free minutes");
      mark("freeMinutes");
    }
    await awaitText(tutor.page, "#call-status", "Payments live", recordDir ? 300_000 : 60_000);
    mark("paymentsLive");
    await awaitText(student.page, "#call-status", "Payments live", 15_000);
    for (const peer of [student, tutor]) {
      await peer.page.waitForFunction(() => {
        const video = document.querySelector<HTMLVideoElement>("#remote-video");
        return video?.srcObject instanceof MediaStream && video.readyState >= 2 && video.videoWidth > 0;
      }, undefined, { timeout: 15_000 });
    }
    await recordBeat("steadyMeter", 36_000);
    if (process.env.LESSONFARE_MEASURE_CADENCE === "1") {
      const cadence = await tutor.page.evaluate(async () => {
        const status = document.querySelector("#call-status")!;
        const clock = document.querySelector("#paid-time")!;
        const readings: { paidSeconds: number; at: number }[] = [];
        const interruptions: { state: string; at: number }[] = [];
        const recordTime = () => {
          const [minutes, seconds] = clock.textContent!.split(":").map(Number);
          const paidSeconds = minutes * 60 + seconds;
          if (readings.at(-1)?.paidSeconds !== paidSeconds) readings.push({ paidSeconds, at: performance.now() });
        };
        const observer = new MutationObserver(recordTime);
        const states = new MutationObserver(() => {
          if (status.textContent !== "Payments live") interruptions.push({ state: status.textContent!, at: performance.now() });
        });
        observer.observe(clock, { childList: true, characterData: true, subtree: true });
        states.observe(status, { childList: true, characterData: true, subtree: true });
        recordTime();
        await new Promise<void>(resolve => {
          const wait = setInterval(() => {
            if (readings.length < 9 && performance.now() - readings[0].at < 48_000) return;
            clearInterval(wait);
            resolve();
          }, 100);
        });
        observer.disconnect();
        states.disconnect();
        return { readings, interruptions };
      });
      const first = cadence.readings[2];
      const last = cadence.readings.at(-1);
      const paidToWall = first && last && last.at > first.at
        ? (last.paidSeconds - first.paidSeconds) * 1_000 / (last.at - first.at) : 0;
      await writeFile(directory + "/cadence.json", JSON.stringify({ ...cadence, paidToWall }, null, 2) + "\n");
      console.log("steady paid/wall ratio", paidToWall, "interruptions", cadence.interruptions.length);
      if (paidToWall < .98 || cadence.interruptions.length) throw new Error("Steady lesson payments fell behind");
    }
    await student.page.screenshot({ path: directory + "/lesson-student.png" });
    await tutor.page.screenshot({ path: directory + "/lesson-tutor.png" });
    const paidBefore = await tutor.page.locator("#paid-time").textContent();
    mark("manualPause");
    await tutor.page.getByRole("button", { name: "Pause", exact: true }).click();
    await awaitText(student.page, "#call-status", "Paused for a break");
    await new Promise(resolve => setTimeout(resolve, 7_000));
    const pausedPaid = await tutor.page.locator("#paid-time").textContent();
    if (pausedPaid !== paidBefore) throw new Error("The paid timer increased during a manual pause");
    await tutor.page.getByRole("button", { name: "Resume", exact: true }).click();
    mark("manualResume");
    await tutor.page.waitForFunction(previous => document.querySelector("#paid-time")?.textContent !== previous,
      paidBefore, { timeout: 25_000 });
    console.log("payment resumed after break");

    const outages = [];
    let outageFailure: unknown;
    if (cutEvidence) await waitForRehearsal(cutEvidence);
    for (let i = 0; i < drops; i++) {
      const seconds = fullCut ? 15 : [5, 15, 30][i % 3];
      const dropTutor = fullCut ? isolatedRole === "tutor" : i % 2 !== 0;
      const network = isolated ?? (dropTutor ? tutorTransport : studentTransport);
      const online = dropTutor ? student.page : tutor.page;
      const disconnectedAt = Date.now();
      const initialPaid = await online.locator("#paid-time").textContent();
      mark("networkCut");
      await network.cut();
      try {
        await awaitText(online, "#call-status", "Connection lost", 6_000);
        const pausedAfterMs = Date.now() - disconnectedAt;
        await new Promise(resolve => setTimeout(resolve, Math.max(0, seconds * 1_000 - pausedAfterMs)));
        const pausedPaid = await online.locator("#paid-time").textContent();
        if (initialPaid !== pausedPaid) throw new Error("Paid time changed during the disconnected interval.");
        mark("networkRestore");
        await network.restore();
        await online.waitForFunction(previous => document.querySelector("#paid-time")?.textContent !== previous,
          pausedPaid, { timeout: 70_000 });
        mark("networkRecovered");
        const restored = { seconds, role: dropTutor ? "tutor" : "student", pausedAfterMs };
        outages.push(restored);
        console.log("recovered", JSON.stringify(restored));
        await writeFile(directory + "/outages.json", JSON.stringify(outages, null, 2) + "\n");
      } catch (error) {
        outageFailure = error;
        console.error("Outage rehearsal stopped after " + outages.length + " successful recoveries", error);
        break;
      } finally {
        await network.restore();
      }
    }


    await recordBeat("endLesson", 10_000);
    await student.page.getByRole("button", { name: "End lesson" }).click();
    await Promise.all([
      tutor.page.waitForURL("**/r/*"),
      student.page.waitForURL("**/r/*"),
    ]);
    mark("receipt");
    if (tutor.page.url() !== student.page.url()) throw new Error("The two browsers received different receipts");
    const receipt = await tutor.page.locator(".receipt").innerText();
    const confirmed = receipt.match(/Payments confirmed by both sides · (\d+) of (\d+)/);
    if (!confirmed || Number(confirmed[1]) < 2 || confirmed[1] !== confirmed[2]) {
      throw new Error("The receipt did not record both payments: " + receipt);
    }
    await tutor.page.screenshot({ path: directory + "/receipt.png" });
    console.log("shared receipt", tutor.page.url());
    if (recordDir) {
      await sleep(4_000);
      await Promise.all([student.page, tutor.page].map(page => page.getByText("Show payments", { exact: true }).click()));
      await recordBeat("receiptPayments", 9_000);
    }

    await cashOut(tutor.page, studentAddress ? await studentAddress : undefined);
    await tutor.page.screenshot({ path: directory + "/cash-out.png" });
    if (outageFailure) throw outageFailure;
  }
} catch (error) {
  for (const [index, context] of browser.contexts().entries()) {
    const page = context.pages()[0];
    if (!page) continue;
    const detail = await page.locator("main").innerText({ timeout: 2_000 }).catch(() => "No page content");
    console.log("Browser state", index, detail.slice(0, 650));
    await page.screenshot({ path: directory + "/failure-" + index + ".png" }).catch(() => undefined);
  }
  if (launched) {
    await writeFile(directory + "/browser-checkpoint", launched.wsEndpoint(), { mode: 0o600 });
    console.error("Browser checkpoint is available on the test machine for four minutes.");
    await sleep(240_000);
  }
  throw error;
} finally {
  for (const save of saveBrowserFixtures) await save().catch(() => undefined);
  if (recordDir) {
    for (const context of [...browser.contexts(), ...(isolated?.browser.contexts() ?? [])]) {
      await context.close().catch(() => undefined);
    }
  }
  await browser.close();
  if (isolated) await isolated.close();
  await launched?.close();
  studentTransport.close();
  tutorTransport.close();
  if (recordDir) await writeFile(join(recordDir, "moments.json"), JSON.stringify(moments, null, 2) + "\n");
}
