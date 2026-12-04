import { resolve } from "node:path";
import { api, isSameOrigin, json } from "./api.ts";
import { accountFor } from "./auth.ts";
import { signalling, type SignalData } from "./lessons.ts";
import { startMaintenance } from "./maintenance.ts";

const dist = resolve(process.env.LESSONFARE_DIST ?? "dist");
const headers = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

Bun.serve<SignalData>({
  hostname: process.env.HOST ?? "127.0.0.1",
  port: Number(process.env.PORT ?? 8786),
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
