import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import * as core from "@idpass/data-collect-core";
import manifest from "../package.json" with { type: "json" };

const root = new URL("../", import.meta.url);
const browser = process.execArgv.includes("--conditions=browser");
const entry = browser ? manifest.browser : manifest.module;
assert.equal(import.meta.resolve(manifest.name), new URL(entry, root).href);
assert.equal(typeof core.EntityStoreImpl, "function");
assert.equal(typeof core.PostgresEntityStorageAdapter, browser ? "undefined" : "function");

if (!browser) {
  const load = createRequire(import.meta.url);
  assert.equal(load.resolve(manifest.name), fileURLToPath(new URL(manifest.main, root)));
  assert.equal(typeof load(manifest.name).EntityStoreImpl, "function");
  await access(new URL(manifest.types, root));
  await access(new URL(manifest.exports["./types"].browser, root));
}
