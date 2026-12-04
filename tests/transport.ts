import { createServer } from "node:http";
import { connect, type Socket } from "node:net";

// The browser still verifies HTTPS against the real host. The test can drop
// existing tunnels and reject reconnects without injecting code into the app.
export async function transport(hosts: string[], overrides: Record<string, string> = {}) {
  const streams = new Set<Socket>();
  let online = true;
  const server = createServer((_request, response) => response.writeHead(405).end());
  server.on("connect", (request, socket: Socket, head) => {
    let target: URL;
    try {
      target = new URL("https://" + request.url);
      if (!online || target.port && target.port !== "443" || !hosts.includes(target.hostname)) {
        socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
        return;
      }
    } catch {
      socket.destroy();
      return;
    }
    const upstream = connect(443, overrides[target.hostname] ?? target.hostname);
    streams.add(socket);
    streams.add(upstream);
    const close = () => {
      streams.delete(socket);
      streams.delete(upstream);
      socket.destroy();
      upstream.destroy();
    };
    socket.on("error", close).on("close", close);
    upstream.on("error", close).on("close", close);
    upstream.once("connect", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test transport unavailable");
  return {
    url: "http://127.0.0.1:" + address.port,
    cut() {
      online = false;
      for (const stream of streams) stream.destroy();
    },
    restore() { online = true; },
    close() {
      for (const stream of streams) stream.destroy();
      server.close();
    },
  };
}
