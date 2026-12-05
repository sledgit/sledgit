// Bundle the trials server into two files with no dependencies to install: dist/server/web.mjs and worker.mjs.
// The web bundle must not contain the key-handling or network code; this script fails if it does.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
const out = new URL("../dist/server/", import.meta.url).pathname;
for (const name of ["web", "worker"]) {
  await build({ entryPoints: [new URL(`../src/server/bin/${name}.ts`, import.meta.url).pathname], outfile: `${out}${name}.mjs`, bundle: true, platform: "node", format: "esm", target: "node22", legalComments: "none", logLevel: "warning" });
  const text = readFileSync(`${out}${name}.mjs`, "utf8");
  if (name === "web") for (const bad of ["x-cg-pro-api-key", "sendTransaction", "fromSecretKey", "fetch("]) if (text.includes(bad)) { console.error(`web bundle contains ${bad}`); process.exit(1); }
  console.log(`${name}.mjs ${text.length} bytes sha256 ${createHash("sha256").update(text).digest("hex")}`);
}
