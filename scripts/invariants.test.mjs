import assert from "node:assert/strict";
import test from "node:test";
import {
  checkCommitMessage,
  checkRepo,
  consoleViolations,
  idbCommitViolations,
  packageBoundaryViolations,
  piiLogViolations,
  pullSinceViolations,
  requireViolations,
  tenantFilterViolations,
  unconditionalSkipViolations,
} from "./invariants.mjs";

const skipCall = ["describe", "skip"].join(".");
const consoleCall = ["console", "log"].join(".");
const tracker = ["Open", "Project #1135"].join("");

test("flags an unconditional skipped suite", () => {
  const source = `${skipCall}("not running", () => {})`;
  assert.equal(unconditionalSkipViolations(source, "sample.test.ts").length, 1);
  assert.equal(unconditionalSkipViolations("const gate = flag ? describe : describe.skip;", "sample.test.ts").length, 0);
});

test("flags console.log and allows createLogger", () => {
  assert.equal(consoleViolations(`${consoleCall}("hi")`, "src/a.ts").length, 1);
  assert.equal(consoleViolations("const log = createLogger('a');\nlog.info('hi');", "src/a.ts").length, 0);
  assert.equal(consoleViolations("/* console.log('doc') */", "src/a.ts").length, 0);
});

test("flags require() in datacollect source", () => {
  const source = `const nodeCrypto = require("crypto");`;
  assert.equal(requireViolations(source, "packages/datacollect/src/a.ts").length, 1);
  assert.equal(requireViolations(`import { createHash } from "node:crypto";`, "a.ts").length, 0);
});

test("flags a pull that drops since", () => {
  const dropped = `async pull(since?: string): Promise<void> {\n  await legacy.pullData();\n}`;
  const forwarded = `async pull(since?: string): Promise<void> {\n  await legacy.pullData(undefined, since);\n}`;
  assert.equal(pullSinceViolations(dropped, "wrapper.ts").length, 1);
  assert.equal(pullSinceViolations(forwarded, "wrapper.ts").length, 0);
});

test("flags an IndexedDB write that resolves on request success", () => {
  const source = `\n  async saveEntity(): Promise<void> {\n    objectStore.put(row);\n    request.onsuccess = () => resolve();\n  }\n`;
  const committed = `\n  async saveEntity(): Promise<void> {\n    objectStore.put(row);\n    return commitTransaction(transaction);\n  }\n`;
  assert.equal(idbCommitViolations(source, "IndexedDbEntityStorageAdapter.ts").length, 1);
  assert.equal(idbCommitViolations(committed, "IndexedDbEntityStorageAdapter.ts").length, 0);
});

test("flags beneficiary identifiers in log calls", () => {
  assert.equal(piiLogViolations("log.error(`failed for ${email}`)", "a.ts").length, 1);
  assert.equal(piiLogViolations("log.info({ email: user.email }, 'created')", "a.ts").length, 1);
  assert.equal(piiLogViolations("log.info({ userId }, 'created')", "a.ts").length, 0);
});

test("flags an entities query with no tenant filter", () => {
  const bad = "await client.query(`SELECT * FROM entities WHERE guid = $1`, [guid]);";
  const good = "await client.query(`SELECT * FROM entities WHERE guid = $1 AND tenant_id = $2`, [guid, tenantId]);";
  assert.equal(tenantFilterViolations(bad, "store.ts").length, 1);
  assert.equal(tenantFilterViolations(good, "store.ts").length, 0);
  const drizzle = "db.select().from(entities).where(eq(entities.tenantId, this.tenantId));";
  assert.equal(tenantFilterViolations(drizzle, "store.ts").length, 0);
});

test("flags a datacollect dependency on an app package", () => {
  const findings = packageBoundaryViolations({ dependencies: { express: "1.0.0" } });
  assert.equal(findings.length, 1);
  assert.equal(packageBoundaryViolations({ dependencies: { pg: "8.0.0" } }).length, 0);
});

test("commit messages stay one conventional line", () => {
  assert.deepEqual(checkCommitMessage("fix(datacollect): forward since\n"), []);
  assert.equal(checkCommitMessage("fix(datacollect): forward since\n\nmore detail").length > 0, true);
  assert.equal(checkCommitMessage("updated stuff").length > 0, true);
  assert.equal(checkCommitMessage(`fix: ${tracker}`).length > 0, true);
  assert.deepEqual(checkCommitMessage("Merge pull request #3 from example/branch\n"), []);
});

test("the repository satisfies the invariants", () => {
  const findings = checkRepo(new URL("..", import.meta.url).pathname);
  assert.deepEqual(findings, []);
});
