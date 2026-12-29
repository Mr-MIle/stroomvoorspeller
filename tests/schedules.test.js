// Elke start in vercel.json moet uitkomen bij een workflow die via /api/trigger mag starten.
const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs"), path = require("node:path");
const lees = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");
const toegestaan = Object.fromEntries([...lees("api/trigger.js").matchAll(/^\s+'([\w-]+)': '([\w-]+\.yml)',$/gm)].map((m) => [m[1], m[2]]));
const schemas = Object.entries(JSON.parse(lees("vercel.json")).schedules);
const vanVercel = new Set(schemas.map(([, s]) => new URL(s.path, "https://x.nl").searchParams.get("workflow")));

test("vercel.json: elk schema start een bestaande, toegestane workflow met GET", () => {
  assert.ok(schemas.length > 0);
  for (const [naam, s] of schemas) {
    const w = new URL(s.path, "https://x.nl").searchParams.get("workflow");
    assert.ok(toegestaan[w], `${naam}: ${w} staat niet in api/trigger.js`);
    assert.match(lees(".github/workflows/" + toegestaan[w]), /^  workflow_dispatch:/m, `${w} heeft geen workflow_dispatch`);
    assert.strictEqual(s.requestMethod, "GET", naam);
    assert.strictEqual(s.schedule.split(" ").length, 5, naam);
  }
});

test("workflows met een GitHub-cron starten ook via Vercel", () => {
  for (const f of fs.readdirSync(path.join(__dirname, "../.github/workflows"))) {
    if (/^\s+- cron:/m.test(lees(".github/workflows/" + f))) assert.ok(vanVercel.has(f.replace(".yml", "")), f + " heeft alleen een GitHub-cron");
  }
});

test("weektweet heeft geen tweede start (zou dubbel posten)", () => {
  assert.doesNotMatch(lees(".github/workflows/weekly-tweet.yml"), /^\s+- cron:/m);
  assert.strictEqual(schemas.filter(([, s]) => s.path.endsWith("=weekly-tweet")).length, 1);
});
