// Local preview: serves public/ and /api/chat on http://localhost:3000 (this computer only).
// Run: npm run dev   (reads the key from .env if that file exists)
import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as chat from "./api/chat.js";

const PORT = Number(process.env.PORT) || 3000;
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "public");
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".webp": "image/webp",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    try {
      if (url.pathname === "/api/chat") {
        const handler = chat[req.method];
        if (!handler) {
          res.writeHead(405).end();
          return;
        }
        const aborter = new AbortController();
        res.on("close", () => {
          if (!res.writableFinished) aborter.abort();
        });
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
        const request = new Request(url, {
          method: req.method,
          headers,
          body: req.method === "POST" ? Buffer.concat(chunks) : undefined,
          signal: aborter.signal,
        });
        const response = await handler(request);
        res.writeHead(response.status, Object.fromEntries(response.headers));
        if (response.body) for await (const chunk of response.body) res.write(chunk);
        res.end();
        return;
      }

      const rel = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname);
      const file = path.normalize(path.join(ROOT, rel));
      if (!file.startsWith(ROOT + path.sep)) {
        res.writeHead(403).end();
        return;
      }
      const data = await readFile(file);
      res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
      res.end(data);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "EISDIR") {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Не найдено");
      } else {
        console.error(err);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }
    }
  })
  .listen(PORT, "127.0.0.1", () => {
    console.log(`Сайт: http://localhost:${PORT}`);
    console.log(process.env.ANTHROPIC_API_KEY ? "Ключ API найден." : "Ключа API нет: чат покажет «не подключён».");
  });
