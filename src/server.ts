import { resolve } from "node:path";
import { api, isSameOrigin, json } from "./api.ts";
import { accountFor } from "./auth.ts";
import { signalling, type SignalData } from "./lessons.ts";
import { startMaintenance } from "./maintenance.ts";

const dist = resolve(process.env.LESSONFARE_DIST ?? "dist");
const videoDir = process.env.LESSONFARE_VIDEO_DIR;
const headers = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

const videoPage = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>LessonFare demo</title>
<style>
  body { max-width: 68rem; margin: 2rem auto; padding: 0 1rem; background: #151a16; color: #f7f4e8; font: 1rem system-ui; }
  video { width: 100%; } a { color: #dbefac; }
</style>
<main>
  <h1>LessonFare demo</h1>
  <video controls playsinline preload="metadata" aria-label="LessonFare demo recording">
    <source src="/video/lessonfare.mp4" type="video/mp4">
    <track kind="captions" src="/video/lessonfare.vtt" srclang="en" label="English" default>
  </video>
  <p><a href="/video/lessonfare.vtt" download>Download captions</a></p>
</main>
</html>`;

async function demoVideo(request: Request, path: string) {
  if (!videoDir) return null;
  const video = Bun.file(resolve(videoDir, "lessonfare.mp4"));
  const captions = Bun.file(resolve(videoDir, "lessonfare.vtt"));
  const mediaHeaders = { ...headers, "X-Robots-Tag": "noindex, nofollow", "Cache-Control": "no-cache" };
  if (path === "/video") {
    if (!await video.exists() || !await captions.exists()) return null;
    return new Response(request.method === "HEAD" ? null : videoPage, {
      headers: { ...mediaHeaders, "Content-Type": "text/html; charset=utf-8" },
    });
  }
  if (path === "/video/lessonfare.vtt" && await captions.exists()) {
    return new Response(request.method === "HEAD" ? null : captions, {
      headers: { ...mediaHeaders, "Content-Type": "text/vtt; charset=utf-8" },
    });
  }
  if (path !== "/video/lessonfare.mp4" || !await video.exists()) return null;
  const videoHeaders = { ...mediaHeaders, "Content-Type": "video/mp4", "Accept-Ranges": "bytes" };
  const range = request.headers.get("range");
  if (!range) return new Response(request.method === "HEAD" ? null : video, {
    headers: { ...videoHeaders, "Content-Length": String(video.size) },
  });
  const parts = /^bytes=(\d*)-(\d*)$/.exec(range);
  const start = parts?.[1] ? Number(parts[1]) : Math.max(0, video.size - Number(parts?.[2]));
  const end = parts?.[1] && parts[2] ? Math.min(Number(parts[2]), video.size - 1) : video.size - 1;
  if (!parts || start > end || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
    return new Response(null, { status: 416, headers: { ...videoHeaders, "Content-Range": "bytes */" + video.size } });
  }
  return new Response(request.method === "HEAD" ? null : video.slice(start, end + 1), {
    status: 206,
    headers: { ...videoHeaders, "Content-Range": `bytes ${start}-${end}/${video.size}`,
      "Content-Length": String(end - start + 1) },
  });
}

Bun.serve<SignalData>({
  hostname: process.env.HOST ?? "127.0.0.1",
  port: Number(process.env.PORT ?? 8786),
  idleTimeout: 20,
  maxRequestBodySize: 16_384,
  websocket: signalling,
  async fetch(request, server) {
    const path = new URL(request.url).pathname;
    if (path === "/healthz") return Response.json({ ok: true }, { headers });
    if (path === "/signal") {
      const account = isSameOrigin(request) && accountFor(request);
      if (!account) return json({ error: "Sign in to join a lesson." }, 401);
      if (server.upgrade(request, { data: { key: account.pubkey } })) return;
      return json({ error: "The lesson connection could not open." }, 400);
    }
    if (path.startsWith("/api/")) {
      const ip = process.env.LESSONFARE_ORIGIN && request.headers.get("x-lessonfare-client-ip") ||
        server.requestIP(request)?.address || "unknown";
      let response;
      try {
        response = await api(request, path, ip);
      } catch (error) {
        console.error("Unexpected request error:", error instanceof Error ? error.message : "");
        response = json({ error: "LessonFare could not complete that request. Try again shortly." }, 500);
      }
      for (const [key, value] of Object.entries(headers)) response.headers.set(key, value);
      return response;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers });
    }
    if (path === "/video" || path.startsWith("/video/")) {
      return await demoVideo(request, path) ?? new Response("Page not found", { status: 404, headers });
    }

    const asset = /^\/assets\/[\w.-]+$/.test(path);
    const page = /^\/(?:teach|join|demo|t\/[a-z0-9-]+|r\/[a-z0-9-]+)?$/.test(path);
    if (!asset && !page) return new Response("Page not found", { status: 404, headers });

    const file = Bun.file(dist + (asset ? path : "/index.html"));
    if (!(await file.exists())) return new Response("Page not found", { status: 404, headers });

    const gzip = asset && /(?:^|[, ])gzip(?:[, ]|$)/i.test(request.headers.get("accept-encoding") ?? "");
    const compressed = Bun.file(file.name + ".gz");
    const useCompression = gzip && await compressed.exists();
    return new Response(request.method === "HEAD" ? null : useCompression ? compressed : file, {
      headers: {
        ...headers,
        "Content-Type": file.type,
        "Cache-Control": asset ? "public, max-age=31536000, immutable" : "no-cache",
        ...(asset ? { Vary: "Accept-Encoding" } : {}),
        ...(useCompression ? { "Content-Encoding": "gzip" } : {}),
      },
    });
  },
});
startMaintenance();
