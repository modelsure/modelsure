#!/usr/bin/env node
// Build the web app and copy it into the Python package, so `modelsure serve` (and the wheel) carry it.
// The copy lands in engine/src/modelsure/api/static/, which git ignores and the wheel includes.
// Usage: node scripts/build-app.mjs            build app/ with pnpm, then copy app/dist
//        node scripts/build-app.mjs --no-build copy an existing app/dist

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "app", "dist");
const target = path.join(root, "engine", "src", "modelsure", "api", "static");

if (!process.argv.includes("--no-build")) {
  execFileSync("pnpm", ["--filter", "app", "build"], { cwd: root, stdio: "inherit" });
}
if (!fs.existsSync(path.join(dist, "index.html"))) {
  console.error("app/dist/index.html is missing. Build the app first: pnpm --filter app build");
  process.exit(1);
}

fs.rmSync(target, { recursive: true, force: true });
fs.cpSync(dist, target, { recursive: true });

const files = fs.readdirSync(target, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length;
console.log(`Copied the web app (${files} files) to ${path.relative(root, target)}`);
