import { resolve } from "node:path";

const dist = resolve(process.env.LESSONFARE_DIST ?? "dist");
const headers = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

Bun.serve({
  hostname: process.env.HOST ?? "127.0.0.1",
  port: Number(process.env.PORT ?? 8786),
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/healthz") return Response.json({ ok: true }, { headers });
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers });
    }

    const asset = /^\/assets\/[\w.-]+$/.test(path);
    const page = /^\/(?:teach|join|t\/[a-z0-9-]+|r\/[a-z0-9-]+)?$/.test(path);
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
