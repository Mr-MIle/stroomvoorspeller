// Testopstelling op je eigen computer: een echte Home Assistant met een nagebootste meter en batterij,
// plus het ontvangstpunt en de site.   node ontvangstpunt/start-test.mjs   (Docker Desktop moet aanstaan)
// Opnieuw beginnen:                    node ontvangstpunt/start-test.mjs opnieuw
import { execFileSync as x } from "node:child_process"; import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { fileURLToPath } from "node:url";
const HIER = path.dirname(fileURLToPath(import.meta.url)), NAAM = "sv-koppeltest", IMAGE = "ghcr.io/home-assistant/home-assistant:stable";
const HA = process.env.HA_REPO || path.join(HIER, "..", "..", "stroomvoorspeller-ha"), TAK = process.env.HA_TAK || "batterij-koppelen";
const stil = (...a) => x(a[0], a.slice(1), { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const db = path.join(os.tmpdir(), "sv-koppeltest.sqlite");
try { stil("docker", "version"); } catch { console.log("Docker Desktop staat niet aan. Start dat eerst."); process.exit(1); }
let er = stil("docker", "ps", "-a", "--format", "{{.Names}}").split("\n").includes(NAAM);
if (process.argv[2] === "opnieuw") {
  if (er) stil("docker", "rm", "-f", NAAM);
  try { stil("docker", "volume", "rm", NAAM); } catch {}
  fs.rmSync(db, { force: true }); er = false;
}
if (!er) {
  console.log("Home Assistant klaarzetten...");
  const map = fs.mkdtempSync(path.join(os.tmpdir(), "sv-ha-")), cc = path.join(map, "custom_components");
  fs.writeFileSync(path.join(map, "i.tar"), x("git", ["-C", HA, "archive", "--format=tar", TAK, "custom_components"], { maxBuffer: 1e8 }));
  x("tar", ["-xf", "i.tar"], { cwd: map }); fs.rmSync(path.join(map, "i.tar"));
  const c = path.join(cc, "stroomvoorspeller", "const.py");
  fs.writeFileSync(c, fs.readFileSync(c, "utf8").replace(/^BATTERY_URL: Final = .*$/m, 'BATTERY_URL: Final = "http://host.docker.internal:8787"').replace(/^BATTERY_PAGE: Final = .*$/m, 'BATTERY_PAGE: Final = "http://localhost:8788/batterij-besparing"'));
  fs.copyFileSync(path.join(HIER, "testhuis", "configuration.yaml"), path.join(map, "configuration.yaml"));
  fs.cpSync(path.join(HIER, "testhuis", "onderdeel"), path.join(cc, "testhuis"), { recursive: true });
  stil("docker", "create", "--name", NAAM, "-p", "127.0.0.1:8123:8123", "--add-host", "host.docker.internal:host-gateway", "-v", NAAM + ":/config", IMAGE);
  stil("docker", "cp", map + "/.", NAAM + ":/config"); fs.rmSync(map, { recursive: true, force: true });
}
stil("docker", "start", NAAM);
process.on("SIGINT", () => { try { stil("docker", "stop", NAAM); } catch {} process.exit(); });
console.log("Wachten op Home Assistant (de eerste keer een minuut of 2)...");
for (let i = 0; i < 120; i++) { if (await fetch("http://localhost:8123/manifest.json").then((r) => r.ok, () => false)) break; await new Promise((r) => setTimeout(r, 2000)); }
console.log("Home Assistant: http://localhost:8123   (stoppen: Ctrl+C)");
process.argv = [process.argv[0], path.join(HIER, "lokaal.mjs"), db];
await import("./lokaal.mjs");
let klaar = false;
for (let i = 0; i < 120 && !klaar; i++) {
  try { stil("docker", "exec", NAAM, "test", "-f", "/config/geschiedenis-klaar"); klaar = true; } catch { if (!i) console.log("De nagebootste meter vult nu 9 dagen geschiedenis. Dat duurt ongeveer 5 minuten; maak intussen je account in Home Assistant."); await new Promise((r) => setTimeout(r, 5000)); }
}
console.log(klaar ? "Geschiedenis staat klaar. Je kunt nu je batterij koppelen." : "De geschiedenis kwam niet klaar. Begin opnieuw met: node ontvangstpunt/start-test.mjs opnieuw");
