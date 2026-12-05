// The trial code lives in agent/src/trials. The page runs the same code in the browser from a copy made here.
// `node scripts/sync-trials.mjs` rewrites the copy; `--check` exits 1 if it has drifted (the site test runs that).
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
export const FILES = ["sha256", "card", "backtest", "trials"];
const src = (f) => new URL(`../../agent/src/trials/${f}.ts`, import.meta.url), dst = (f) => new URL(`../src/lib/trials/${f}.ts`, import.meta.url);
/** The copy: a header, and relative imports without the .js ending the site's bundler does not resolve. */
export const copyOf = (f) => `// COPY of agent/src/trials/${f}.ts so the browser runs the same code. Do not edit: run scripts/sync-trials.mjs.\n`
  + readFileSync(src(f), "utf8").replace(/(from "\.\/[a-z0-9-]+)\.js"/g, '$1"');
export const drifted = () => FILES.filter((f) => { try { return readFileSync(dst(f), "utf8") !== copyOf(f); } catch { return true; } });
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  if (process.argv.includes("--check")) { const d = drifted(); if (d.length) { console.error(`out of date: ${d.join(", ")}`); process.exit(1); } }
  else { mkdirSync(new URL("../src/lib/trials/", import.meta.url), { recursive: true }); for (const f of FILES) writeFileSync(dst(f), copyOf(f)); console.log(`copied ${FILES.length} files`); }
}
