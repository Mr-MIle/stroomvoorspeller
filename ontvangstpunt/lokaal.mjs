// Alles op je eigen computer: de site op http://localhost:8788 en het ontvangstpunt op http://localhost:8787.
//   node ontvangstpunt/lokaal.mjs [databasebestand]
// D1 is SQLite, dus node:sqlite doet hier hetzelfde werk. Zie ook tests/ontvangstpunt.test.js.
import fs from "node:fs"; import path from "node:path"; import http from "node:http";
import { DatabaseSync } from "node:sqlite"; import { fileURLToPath, pathToFileURL } from "node:url";
import worker from "./worker.mjs";
const HIER = path.dirname(fileURLToPath(import.meta.url));

export function nepD1(bestand = ":memory:") {
  const db = new DatabaseSync(bestand);
  db.exec(fs.readFileSync(path.join(HIER, "schema.sql"), "utf8"));
  const maak = (sql, args = []) => ({
    bind: (...a) => maak(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => { db.prepare(sql).run(...args); },
    nu: () => db.prepare(sql).run(...args),
  });
  return {
    prepare: (sql) => maak(sql),
    async batch(l) { db.exec("BEGIN"); try { l.forEach((s) => s.nu()); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; } },
    db,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const env = { DB: nepD1(process.argv[2] || ":memory:"), LOKAAL: "1" };
  http.createServer(async (q, r) => {
    const stuk = []; for await (const c of q) stuk.push(c);
    const heeftBody = !["GET", "HEAD", "OPTIONS"].includes(q.method) && stuk.length;
    const a = await worker.fetch(new Request("http://localhost:8787" + q.url, { method: q.method, headers: q.headers, body: heeftBody ? Buffer.concat(stuk) : undefined }), env);
    console.log(new Date().toLocaleTimeString("nl-NL"), q.method, q.url, a.status);
    r.writeHead(a.status, Object.fromEntries(a.headers)); r.end(Buffer.from(await a.arrayBuffer()));
  }).listen(8787, () => console.log("Ontvangstpunt: http://localhost:8787"));
  const P = path.join(HIER, "..", "public");
  const T = { ".html": "text/html;charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
  http.createServer((q, r) => {
    const f = path.join(P, path.normalize(decodeURIComponent(q.url.split("?")[0])));
    const k = f.startsWith(P) && [f, f + ".html", path.join(f, "index.html")].find((x) => fs.existsSync(x) && fs.statSync(x).isFile());
    if (!k) { r.statusCode = 404; return r.end("niet gevonden"); }
    r.setHeader("content-type", T[path.extname(k)] || "application/octet-stream"); r.setHeader("cache-control", "no-store"); r.end(fs.readFileSync(k));
  }).listen(8788, "127.0.0.1", () => console.log("Site:          http://localhost:8788/batterij-besparing"));
}
