import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";

const site = process.env.LESSONFARE_TEST_URL ?? "https://lessonfare.geiser.cloud";
const directory = process.env.LESSONFARE_DEMO_STATE;
const lessonLimit = Number(process.env.LESSONFARE_DEMO_LIMIT_MS ?? "180000");
if (!Number.isSafeInteger(lessonLimit) || lessonLimit < 30_000 || lessonLimit > 900_000) {
  throw new Error("The demo lesson limit must be between 30 seconds and 15 minutes.");
}
if (!directory) throw new Error("Set LESSONFARE_DEMO_STATE to a private local directory.");
await mkdir(directory, { recursive: true, mode: 0o700 });
async function readOptional(path: string) {
  return readFile(path, "utf8").catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
}

const seedFile = join(directory, "demo-prf");
let seed = await readOptional(seedFile);
if (seed === null) {
  seed = randomBytes(32).toString("hex");
  await writeFile(seedFile, seed, { mode: 0o600, flag: "wx" });
}
const credentialFile = join(directory, "credentials.json");
const saved = JSON.parse(await readOptional(credentialFile) ?? "[]");
const args = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required"];
const ingress = process.env.LESSONFARE_TEST_INGRESS;
if (ingress) {
  args.push("--host-resolver-rules=MAP " + new URL(site).hostname + " " + ingress + ", MAP fiber-hub.geiser.cloud " + ingress);
}
const context = await chromium.launchPersistentContext(join(directory, "chromium"), {
  args, permissions: ["camera", "microphone"],
});
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => void context.close());
}
const page = context.pages()[0] ?? await context.newPage();
const cdp = await context.newCDPSession(page);
await cdp.send("WebAuthn.enable");
const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
  protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal",
  hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true,
  automaticPresenceSimulation: true,
} });
for (const credential of saved) {
  await cdp.send("WebAuthn.addCredential", { authenticatorId, credential });
}
let saving = Promise.resolve();
function rememberCredentials() {
  saving = saving.then(async () => {
    const { credentials } = await cdp.send("WebAuthn.getCredentials", { authenticatorId });
    await writeFile(credentialFile + ".next", JSON.stringify(credentials), { mode: 0o600 });
    await rename(credentialFile + ".next", credentialFile);
  });
  return saving;
}
cdp.on("WebAuthn.credentialAdded", () => void rememberCredentials().catch(error => {
  console.error("Could not save the demo tutor passkey:", error.message);
  void context.close();
}));
await page.addInitScript(({ origin, seed }) => {
  if (location.origin !== origin) return;
  // CDP exports the virtual credential and omits its PRF seed. Persist the
  // demo tutor's testnet identity across browser restarts on this host.
  const credentials = navigator.credentials;
  function demoCredential<T>(original: (options?: T) => Promise<Credential | null>) {
    return async (options?: T) => {
      const result = await original(options);
      if (result instanceof PublicKeyCredential) {
        const extensions = result.getClientExtensionResults.bind(result);
        result.getClientExtensionResults = () => ({
          ...extensions(), prf: { enabled: true, results: { first: Uint8Array.fromHex(seed).buffer } },
        });
      }
      return result;
    };
  }
  credentials.create = demoCredential(credentials.create.bind(credentials));
  credentials.get = demoCredential(credentials.get.bind(credentials));
  const realMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async options => {
    const stream = await realMedia({ audio: options?.audio, video: false });
    if (!options?.video) return stream;
    const canvas = document.createElement("canvas");
    canvas.width = 960;
    canvas.height = 540;
    const drawing = canvas.getContext("2d")!;
    const video = canvas.captureStream(8).getVideoTracks()[0];
    stream.addTrack(video);
    const paint = () => {
      drawing.fillStyle = "#212620";
      drawing.fillRect(0, 0, canvas.width, canvas.height);
      drawing.fillStyle = "#dbefac";
      drawing.font = "bold 56px system-ui";
      drawing.fillText("LessonFare demo tutor", 84, 210);
      drawing.fillStyle = "#f7f4e8";
      drawing.font = "36px system-ui";
      drawing.fillText("Practise a greeting in English.", 84, 284);
      drawing.font = "26px system-ui";
      drawing.fillText("This is an automated lesson.", 84, 408);
      if (video.readyState === "live") setTimeout(paint, 125);
    };
    paint();
    return stream;
  };
}, { origin: new URL(site).origin, seed: seed.trim() });
page.on("dialog", dialog => void dialog.accept());

async function openTutor(create: boolean) {
  await page.goto(site + "/teach");
  if (create) {
    await page.getByLabel("Display name").fill("LessonFare demo tutor");
    await page.getByLabel("One-line introduction").fill("An automated English practice lesson with real testnet payments.");
    await page.getByLabel("Languages").fill("English");
    await page.getByRole("button", { name: "Create with passkey" }).click();
  } else {
    await page.getByRole("button", { name: "I already have a tutor page" }).click();
  }

  const link = page.locator("#share-link");
  const accept = page.getByRole("button", { name: "Accept lesson" });
  const end = page.getByRole("button", { name: "End lesson" });
  const receipt = page.getByRole("heading", { name: "Lesson receipt" });
  await link.or(accept).or(end).or(receipt).first().waitFor({ timeout: 60_000 });
  if (!await link.isVisible()) return;
  const handle = new URL(await link.inputValue()).pathname.split("/").at(-1)!;
  await rememberCredentials();
  const available = page.getByRole("checkbox", { name: "I'm available now" });
  if (await available.isChecked()) {
    await available.uncheck();
    await page.getByText("You’re unavailable for new lessons.").waitFor();
  }
  await available.check();
  await page.getByText("You’re available for a lesson.", { exact: false }).waitFor({ timeout: 210_000 });
  console.log("Demo tutor ready", handle);
}

try {
  const session = await context.request.get(site + "/api/session").then(async response =>
    response.ok() ? response.json() : null, () => null);
  await openTutor(saved.length === 0 || (session && !session.tutor));
  while (true) {
    const accept = page.getByRole("button", { name: "Accept lesson" });
    const end = page.getByRole("button", { name: "End lesson" });
    const receipt = page.getByRole("heading", { name: "Lesson receipt" });
    await accept.or(end).or(receipt).first().waitFor({ timeout: 0 });
    if (await receipt.isVisible()) {
      await openTutor(false);
      continue;
    }
    if (await accept.isVisible()) await accept.click();
    await end.waitFor({ timeout: 30_000 });
    const microphone = page.getByRole("button", { name: "Mute mic" });
    if (await microphone.isVisible()) await microphone.click();
    const result = await page.waitForURL("**/r/*", { timeout: lessonLimit }).then(() => true, () => false);
    if (!result) {
      await end.click();
      await page.waitForURL("**/r/*", { timeout: 15_000 });
    }
    await openTutor(false);
  }
} finally {
  await context.close();
}
