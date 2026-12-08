// Local demo server. It serves the web app built from this checkout on
// localhost and forwards /api and /signal to a running LessonFare service,
// by default the hosted testnet demo. The passkey, the browser's Fiber node,
// every payment and the call run on this machine. Account funding, the hub,
// lesson matching, the demo tutors and receipts stay with the service, which
// keeps the treasury key and hub RPC and applies its own per-address limits.
import { resolve } from "node:path";

const upstream = new URL(process.env.LESSONFARE_UPSTREAM ?? "https://lessonfare.geiser.cloud");
const dist = resolve(process.env.LESSONFARE_DIST ?? "dist");
const port = Number(process.env.PORT ?? 8786);
const headers = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
type Relay = { cookie: string; remote?: WebSocket; queue: (string | Uint8Array<ArrayBuffer>)[] };
// Bun's WebSocket client takes request headers; the DOM types in this project do not list them.
const Upstream = WebSocket as unknown as new (url: URL, options: { headers: Record<string, string> }) => WebSocket;

// The same check the service makes: only this page may post or open signalling.
const sameOrigin = (request: Request) => request.headers.get("origin") === new URL(request.url).origin;

async function forward(request: Request, path: string) {
  if (request.method !== "GET" && !sameOrigin(request)) {
    return Response.json({ error: "Open LessonFare in its own tab." }, { status: 403, headers });
  }
  const outgoing = new Headers({ Origin: upstream.origin });
  for (const name of ["accept", "content-type", "cookie"]) {
    const value = request.headers.get(name);
    if (value) outgoing.set(name, value);
  }
  const reply = await fetch(new URL(path + new URL(request.url).search, upstream), {
    method: request.method,
    headers: outgoing,
    body: request.method === "GET" || request.method === "HEAD" ? undefined : await request.text(),
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  }).catch(() => null);
  if (!reply) return Response.json({ error: "The LessonFare service did not answer. Try again shortly." },
    { status: 503, headers });
  const response = new Response(reply.body, { status: reply.status, headers });
  for (const name of ["content-type", "cache-control"]) {
    const value = reply.headers.get(name);
    if (value) response.headers.set(name, value);
  }
  // The session cookie is Secure for the HTTPS service; this page is plain http://localhost.
  for (const cookie of reply.headers.getSetCookie()) {
    response.headers.append("Set-Cookie", cookie.replace(/;\s*Secure/i, ""));
  }
  return response;
}

Bun.serve<Relay>({
  hostname: "localhost",
  port,
  // Funding requests can wait on the service for up to the browser's 18 second timeout.
  idleTimeout: 30,
  maxRequestBodySize: 16_384,
  websocket: {
    open(socket) {
      const target = new URL("/signal", upstream);
      target.protocol = upstream.protocol === "https:" ? "wss:" : "ws:";
      const remote = new Upstream(target, { headers: { Origin: upstream.origin, Cookie: socket.data.cookie } });
      remote.binaryType = "arraybuffer";
      remote.onopen = () => {
        for (const message of socket.data.queue.splice(0)) remote.send(message);
      };
      remote.onmessage = event => socket.send(typeof event.data === "string" ? event.data : new Uint8Array(event.data));
      remote.onclose = event => socket.close(event.code === 1005 || event.code === 1006 ? 1011 : event.code, event.reason);
      socket.data.remote = remote;
    },
    message(socket, data) {
      const message = typeof data === "string" ? data : new Uint8Array(data);
      const remote = socket.data.remote;
      if (remote?.readyState === WebSocket.OPEN) remote.send(message);
      else socket.data.queue.push(message);
    },
    close(socket) {
      socket.data.remote?.close();
    },
  },
  async fetch(request, server) {
    const path = new URL(request.url).pathname;
    if (path === "/signal") {
      if (!sameOrigin(request)) return Response.json({ error: "Sign in to join a lesson." }, { status: 401, headers });
      if (server.upgrade(request, { data: { cookie: request.headers.get("cookie") ?? "", queue: [] } })) return;
      return Response.json({ error: "The lesson connection could not open." }, { status: 400, headers });
    }
    if (path.startsWith("/api/")) return forward(request, path);
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers });
    }
    const asset = /^\/assets\/[\w.-]+$/.test(path);
    const page = /^\/(?:teach|join|demo|t\/[a-z0-9-]+|r\/[a-z0-9-]+)?$/.test(path);
    const file = Bun.file(dist + (asset ? path : "/index.html"));
    if ((!asset && !page) || !await file.exists()) return new Response("Page not found", { status: 404, headers });
    return new Response(request.method === "HEAD" ? null : file, {
      headers: { ...headers, "Content-Type": file.type, "Cache-Control": "no-cache" },
    });
  },
});
console.log(`LessonFare is running at http://localhost:${port}
On this machine: the web app, your passkey, the Fiber node in your browser and the video call.
Not local: the LessonFare service at ${upstream.origin} (account funding, demo tutors, call setup,
receipts) and the public Fiber testnet hub. Payments are real test CKB on CKB testnet.`);
