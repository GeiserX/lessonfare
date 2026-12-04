import { mkdir } from "node:fs/promises";
import { chromium, type BrowserContext, type Page } from "playwright";

const site = process.env.LESSONFARE_TEST_URL ?? "https://lessonfare.geiser.cloud";
const directory = "test-results/live";
const browser = await chromium.launch({
  args: [
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--autoplay-policy=no-user-gesture-required",
  ],
});

async function open(): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ permissions: ["camera", "microphone"] });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2",
    ctap2Version: "ctap2_1",
    transport: "internal",
    hasResidentKey: true,
    hasUserVerification: true,
    isUserVerified: true,
    hasPrf: true,
    automaticPresenceSimulation: true,
  } });
  page.on("pageerror", error => console.error(error.message));
  page.on("response", response => {
    const url = new URL(response.url());
    if (url.origin === site && url.pathname.startsWith("/api/") && response.status() >= 400) {
      console.warn(url.pathname, response.status());
    }
  });
  return { context, page };
}

async function awaitText(page: Page, selector: string, expected: string, timeout = 30_000) {
  await page.waitForFunction(({ selector, expected }) =>
    (document.querySelector(selector)?.textContent ?? "").includes(expected), { selector, expected }, { timeout });
}

try {
  await mkdir(directory, { recursive: true });
  const tutor = await open();
  await tutor.page.goto(site);
  if (!await tutor.page.evaluate(() => crossOriginIsolated)) throw new Error("Cross-origin isolation is disabled");
  await tutor.page.getByRole("link", { name: "I teach" }).click();
  await tutor.page.getByLabel("Display name").fill("Lessons with Mira");
  await tutor.page.getByLabel("Languages").fill("English");
  await tutor.page.getByRole("button", { name: "Create with passkey" }).click();
  await tutor.page.locator("#share-link").waitFor({ timeout: 45_000 });
  const link = await tutor.page.locator("#share-link").inputValue();
  console.log("tutor link created", link);
  await tutor.page.getByRole("checkbox", { name: "I'm available now" }).check();
  await awaitText(tutor.page, "#progress", "available for a lesson", 190_000);
  console.log("tutor account ready");

  const student = await open();
  await student.page.goto(link);
  await student.page.getByLabel("Your display name").fill("Ada");
  await student.page.getByRole("button", { name: "Continue with passkey" }).click();
  await student.page.getByRole("button", { name: "Get 10 test CKB and request lesson" }).click({ timeout: 190_000 });
  await tutor.page.getByRole("button", { name: "Accept lesson" }).click({ timeout: 35_000 });
  console.log("lesson accepted");
  await awaitText(tutor.page, "#call-status", "Payments live", 60_000);
  await awaitText(student.page, "#call-status", "Payments live", 15_000);
  await student.page.screenshot({ path: directory + "/lesson-student.png" });
  await tutor.page.screenshot({ path: directory + "/lesson-tutor.png" });
  const paidBefore = await tutor.page.locator("#paid-time").textContent();
  await tutor.page.getByRole("button", { name: "Pause", exact: true }).click();
  await awaitText(student.page, "#call-status", "Paused for a break");
  await new Promise(resolve => setTimeout(resolve, 7_000));
  const pausedPaid = await tutor.page.locator("#paid-time").textContent();
  if (pausedPaid !== paidBefore) throw new Error("The paid timer increased during a manual pause");
  await tutor.page.getByRole("button", { name: "Resume", exact: true }).click();
  await tutor.page.waitForFunction(previous => document.querySelector("#paid-time")?.textContent !== previous,
    paidBefore, { timeout: 25_000 });
  console.log("payment resumed after break");

  await student.page.getByRole("button", { name: "End lesson" }).click();
  await Promise.all([
    tutor.page.waitForURL("**/r/*"),
    student.page.waitForURL("**/r/*"),
  ]);
  if (tutor.page.url() !== student.page.url()) throw new Error("The two browsers received different receipts");
  const receipt = await tutor.page.locator(".receipt").innerText();
  if (!/Payments confirmed by both sides · [2-9]\d* of [2-9]\d*/.test(receipt)) {
    throw new Error("The receipt did not record both payments: " + receipt);
  }
  await tutor.page.screenshot({ path: directory + "/receipt.png" });
  console.log("shared receipt", tutor.page.url());

  await tutor.page.goto(site + "/teach");
  await tutor.page.getByRole("button", { name: "I already have a tutor page" }).click();
  await tutor.page.getByRole("button", { name: "View earnings and cash out" }).click({ timeout: 45_000 });
  tutor.page.once("dialog", dialog => void dialog.accept());
  await tutor.page.getByRole("button", { name: "Cash out to your passkey account" }).click({ timeout: 45_000 });
  const settlement = tutor.page.getByRole("link", { name: "Track settlement" });
  await settlement.waitFor({ timeout: 60_000 });
  console.log("cash-out", await settlement.getAttribute("href"));
} catch (error) {
  for (const [index, context] of browser.contexts().entries()) {
    const page = context.pages()[0];
    if (!page) continue;
    console.log("Browser state", index, (await page.locator("main").innerText()).slice(0, 650));
    await page.screenshot({ path: directory + "/failure-" + index + ".png" }).catch(() => undefined);
  }
  throw error;
} finally {
  await browser.close();
}
