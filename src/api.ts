import { accountFor, authenticate, challenge } from "./auth.ts";
import { CreditError, redeemJudgeCode, requestChannel, requestCredit } from "./credit.ts";
import { creditEnabled, refreshPeer, routeTo } from "./hub.ts";
import { available, current, incoming, receipt, results } from "./lessons.ts";
import { BASE, type Tutor } from "./protocol.ts";
import { db, findLesson, findTutor, lessonView } from "./store.ts";

const SLUG = /^[a-z0-9-]{1,70}$/;
const UUID = /^[0-9a-f-]{36}$/;
const cookieName = "lf_session";
const PHOTO = /^data:image\/webp;base64,[A-Za-z0-9+/]+={0,2}$/;
const demoHandles = (process.env.LESSONFARE_DEMO_HANDLES ?? "").split(",")
  .map(handle => handle.trim()).filter(handle => SLUG.test(handle));
const recentReconnects = new Map<string, number>();

function freeDemoTutor() {
  for (const handle of demoHandles) {
    const tutor = findTutor(handle, true);
    if (tutor?.card.available && available(tutor.pubkey) && !current(tutor.pubkey)) return tutor;
  }
  return null;
}

export function isSameOrigin(request: Request) {
  const target = process.env.LESSONFARE_ORIGIN ?? new URL(request.url).origin;
  return request.headers.get("origin") === target;
}

export function json(value: unknown, status = 200, extra?: Record<string, string>) {
  return Response.json(value, { status, headers: {
    "Cache-Control": "no-store",
    ...extra,
  } });
}

function field(value: unknown, max: number, required = true) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.length <= max && (text.length > 0 || !required) ? text : null;
}

function parseTutor(input: Record<string, unknown>) {
  const name = field(input.name, 48);
  const bio = field(input.bio, 160, false);
  const languages = field(input.languages, 90);
  const rate = input.rate;
  const free = input.freeMinutes;
  const photo = input.photo;
  if (photo !== undefined && photo !== null &&
      (typeof photo !== "string" || photo.length > 9_000 || !PHOTO.test(photo))) return null;
  if (!name || bio === null || !languages || typeof rate !== "number" || !Number.isSafeInteger(rate) ||
      rate < BASE / 100 || rate > BASE * 5 || typeof free !== "number" ||
      !Number.isInteger(free) || free < 0 || free > 10) return null;
  return { name, bio, languages, photo: typeof photo === "string" ? photo : null, rate, free };
}

function handleFor(name: string) {
  return (name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9 -]/g, "")
    .trim().replace(/[ -]+/g, "-").slice(0, 40) || "tutor") + "-" + crypto.randomUUID().slice(0, 8);
}

export async function api(request: Request, path: string, ip: string): Promise<Response> {
  if (request.method === "GET") {
    if (path === "/api/demo") {
      const tutor = freeDemoTutor()?.card ?? null;
      return json({ tutor, handle: tutor?.handle ?? null });
    }
    if (path.startsWith("/api/tutor/")) {
      const handle = path.slice("/api/tutor/".length);
      const tutor = SLUG.test(handle) ? findTutor(handle, true) : null;
      if (!tutor) return json({ error: "Tutor unavailable" }, 404);
      const card: Tutor = { ...tutor.card, available: tutor.card.available && available(tutor.pubkey) };
      return json(card);
    }
    if (path.startsWith("/api/receipt/")) {
      const id = path.slice("/api/receipt/".length);
      const result = UUID.test(id) ? receipt(id) : null;
      return result ? json(result) : json({ error: "Receipt unavailable" }, 404);
    }
    const account = accountFor(request);
    if (!account) return json({ error: "Continue with your passkey first." }, 401);
    if (path === "/api/session") {
      return json({ tutor: findTutor(account.pubkey)?.card ?? null, wallet: account.address,
        creditAvailable: creditEnabled() });
    }
    if (path === "/api/earnings") return json({ lessons: results(account.pubkey) });
    return json({ error: "Page not found" }, 404);
  }

  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!isSameOrigin(request)) return json({ error: "Open LessonFare in its own tab." }, 403);
  const text = await request.text();
  if (text.length > 12_288) return json({ error: "Request is too large." }, 413);
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
  } catch {
    return json({ error: "Check the form and try again." }, 400);
  }

  if (path === "/api/challenge") {
    const nonce = challenge(ip);
    return nonce ? json({ nonce }) : json({ error: "Too many sign-in attempts. Try again shortly." }, 429);
  }
  if (path === "/api/session") {
    const signed = authenticate(data, ip);
    if (!signed) return json({ error: "We could not verify your passkey. Try again." }, 401);
    const secure = process.env.LESSONFARE_ORIGIN?.startsWith("https:") ?? false;
    return json({ tutor: findTutor(signed.account.pubkey)?.card ?? null, wallet: signed.account.address,
      creditAvailable: creditEnabled() }, 200, {
      "Set-Cookie": cookieName + "=" + signed.token + "; Path=/; HttpOnly; SameSite=Strict; Max-Age=" +
        signed.maxAge + (secure ? "; Secure" : ""),
    });
  }

  const account = accountFor(request);
  if (!account) return json({ error: "Continue with your passkey first." }, 401);
  if (path === "/api/tutor") {
    const form = parseTutor(data);
    if (!form) return json({ error: "Check your name, languages, rate and free minutes." }, 400);
    db.query(`
      INSERT INTO tutor(pubkey, handle, name, bio, languages, photo, rate, free_minutes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pubkey) DO UPDATE SET name=excluded.name, bio=excluded.bio, languages=excluded.languages,
      photo=coalesce(excluded.photo, tutor.photo), rate=excluded.rate, free_minutes=excluded.free_minutes
    `).run(account.pubkey, handleFor(form.name), form.name, form.bio, form.languages, form.photo, form.rate, form.free);
    return json(findTutor(account.pubkey)?.card);
  }
  if (path === "/api/available") {
    db.query("UPDATE tutor SET available = ? WHERE pubkey = ?").run(Number(data.available === true), account.pubkey);
    return json(findTutor(account.pubkey)?.card);
  }
  if (path === "/api/demo") {
    const name = field(data.name, 48);
    if (!name) return json({ error: "Enter your display name." }, 400);
    const existing = current(account.pubkey);
    if (existing?.student_key === account.pubkey &&
        demoHandles.includes(findTutor(existing.tutor_key)?.card.handle ?? "")) {
      return json(lessonView(existing));
    }
    const tutor = freeDemoTutor();
    const lesson = tutor && incoming(account, tutor.card.handle, name);
    return lesson ? json(lesson) : json({
      error: "All demo tutors are busy. Try again in a minute.",
      code: "demo_busy",
    }, 409);
  }
  if (path === "/api/join") {
    const { handle } = data;
    const name = field(data.name, 48);
    if (!name || typeof handle !== "string" || !SLUG.test(handle)) {
      return json({ error: "Enter your name and a valid lesson link." }, 400);
    }
    const lesson = incoming(account, handle, name);
    return lesson ? json(lesson) : json({ error: "Your tutor is unavailable. Try again in a moment." }, 409);
  }
  try {
    if (path === "/api/judge-code") {
      redeemJudgeCode(account, data.code);
      return json({ accepted: true });
    }
    if (path === "/api/lesson-route") {
      const lesson = typeof data.id === "string" ? findLesson(data.id) : null;
      if (!lesson || lesson.student_key !== account.pubkey || lesson.stage !== "active") {
        return json({ error: "This lesson is unavailable." }, 404);
      }
      const hint = await routeTo(lesson.tutor_key);
      return json({ hint });
    }
    if (path === "/api/lesson-reconnect") {
      const lesson = typeof data.id === "string" ? findLesson(data.id) : null;
      if (!lesson || lesson.stage !== "active" ||
          (lesson.tutor_key !== account.pubkey && lesson.student_key !== account.pubkey)) {
        return json({ error: "This lesson is unavailable." }, 404);
      }
      const now = Date.now();
      for (const [key, at] of recentReconnects) {
        if (now - at >= 15_000) recentReconnects.delete(key);
      }
      if (recentReconnects.has(account.pubkey)) return json({ ready: true });
      recentReconnects.set(account.pubkey, now);
      try {
        const ready = await refreshPeer(account.pubkey);
        if (!ready) recentReconnects.delete(account.pubkey);
        return json({ ready });
      } catch (error) {
        recentReconnects.delete(account.pubkey);
        throw error;
      }
    }
    if (path === "/api/channel") return json(await requestChannel(account, ip));
    if (path === "/api/credit") return json(await requestCredit(account, ip, data.topUp === true));
  } catch (error) {
    if (error instanceof CreditError) return json({ error: error.message, code: error.code }, 409);
    console.error("Funding request failed:", error instanceof Error ? error.message : "");
    return json({ error: "The payment service is taking longer than expected. Try again shortly." }, 503);
  }
  return json({ error: "Page not found" }, 404);
}
