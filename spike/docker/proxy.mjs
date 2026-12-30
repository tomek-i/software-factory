// Question 10: a CONNECT proxy with an allowlist, on a Unix socket, and the TCP bridge used inside the sandbox.
import http from "node:http";
import net from "node:net";
const [mode, socket] = process.argv.slice(2);
const allowed = new Set(["api.anthropic.com:443", "registry.npmjs.org:443"]);
if (mode === "proxy") {
  const server = http.createServer((_, res) => res.writeHead(403).end());
  server.on("connect", (req, client) => {
    client.on("error", () => {});
    if (!allowed.has(req.url)) return client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    const [host, port] = req.url.split(":");
    const upstream = net.connect(Number(port), host, () => {
      client.write("HTTP/1.1 200 OK\r\n\r\n");
      upstream.pipe(client).pipe(upstream);
    });
    upstream.on("error", () => client.destroy());
  });
  server.listen(socket);
} else {
  net.createServer((c) => {
    const s = net.connect(socket);
    c.on("error", () => s.destroy());
    s.on("error", () => c.destroy());
    c.pipe(s).pipe(c);
  }).listen(3128, "127.0.0.1");
}
