#!/usr/bin/env node
// Refresh data/roles.json and client/icons/ from the official BotC toolmaker
// resources (github.com/ThePandemoniumInstitute/botc-release, resources/).
// Use is subject to the Community Created Content Policy.
//
// Usage: node scripts/fetch-roles.mjs [--force]
//   --force  re-download icons that already exist locally

import { mkdir, writeFile, access } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "ThePandemoniumInstitute/botc-release";
const BRANCH = "main";
const RAW = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/`;
const TREE = `https://api.github.com/repos/${REPO}/git/trees/${BRANCH}?recursive=1`;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_JSON = join(ROOT, "data", "roles.json");
const ICON_DIR = join(ROOT, "client", "icons");

const TEAMS = ["townsfolk", "outsider", "minion", "demon"];
const EDITIONS = ["tb", "bmr", "snv", "exp"];
const EVIL = new Set(["minion", "demon"]);
const force = process.argv.includes("--force");

const normId = (s) => s.toLowerCase().replace(/[\s_\-'’]/g, "");

async function get(url, as = "json") {
  const res = await fetch(url, { headers: { "User-Agent": "unmasked-fetch-roles" } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}: ${url}`);
  return as === "json" ? res.json() : Buffer.from(await res.arrayBuffer());
}

const exists = (p) => access(p).then(() => true, () => false);

const source = await get(RAW + "resources/data/roles.json");
const tree = await get(TREE);

// stem ("imp_e") -> repo path, for character icons only
const iconPaths = new Map();
for (const { path, type } of tree.tree) {
  const m = path.match(/^resources\/characters\/[^/]+\/([^/]+)\.(webp|png)$/);
  if (type === "blob" && m) iconPaths.set(m[1], path);
}

const roles = source
  .filter((r) => TEAMS.includes(r.team))
  .map((r) => ({
    srcId: r.id,
    id: normId(r.id),
    name: r.name,
    team: r.team,
    edition: EDITIONS.includes(r.edition) ? r.edition : "exp",
    ability: r.ability,
  }))
  .sort(
    (a, b) =>
      EDITIONS.indexOf(a.edition) - EDITIONS.indexOf(b.edition) ||
      TEAMS.indexOf(a.team) - TEAMS.indexOf(b.team) ||
      a.name.localeCompare(b.name),
  );

const dupes = roles.filter((r, i) => roles.findIndex((o) => o.id === r.id) !== i);
if (dupes.length) throw new Error(`duplicate ids: ${dupes.map((r) => r.id)}`);

await mkdir(ICON_DIR, { recursive: true });
const missing = [];
const out = [];
for (const { srcId, ...role } of roles) {
  // Default token: good characters blue (_g), evil red (_e); fall back to unsuffixed.
  const suffix = EVIL.has(role.team) ? "_e" : "_g";
  const path = iconPaths.get(srcId + suffix) ?? iconPaths.get(srcId);
  let icon = null;
  if (path) {
    const ext = path.split(".").pop();
    const file = join(ICON_DIR, `${role.id}.${ext}`);
    if (force || !(await exists(file))) await writeFile(file, await get(RAW + path, "buffer"));
    icon = `icons/${role.id}.${ext}`;
  } else {
    missing.push(role.id);
  }
  out.push({ ...role, icon });
}

await mkdir(dirname(OUT_JSON), { recursive: true });
await writeFile(OUT_JSON, JSON.stringify(out, null, 2) + "\n");

const counts = {};
for (const r of out) counts[`${r.edition}/${r.team}`] = (counts[`${r.edition}/${r.team}`] ?? 0) + 1;
console.log(`wrote ${out.length} roles to data/roles.json`);
console.table(counts);
if (missing.length) console.warn(`missing icons: ${missing.join(", ")}`);
