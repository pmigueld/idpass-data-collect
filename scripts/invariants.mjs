import fs from "node:fs";
import path from "node:path";

const NODE_BUILTINS = new Set([
  "fs",
  "path",
  "os",
  "crypto",
  "child_process",
  "net",
  "http",
  "https",
  "tls",
  "dns",
  "pg",
  "postgres",
  "express",
  "dotenv",
  "indexeddb",
]);

const PII_NAMES =
  "email|phone|phoneNumber|nationalId|national_id|dateOfBirth|date_of_birth|firstName|lastName|givenName|familyName|streetAddress";

const COMMIT_TYPES =
  "feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert";

export function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'])\/\/.*$/gm, "$1");
}

function walk(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "coverage") {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, predicate, out);
    else if (predicate(full)) out.push(full);
  }
  return out;
}

function isTestFile(file) {
  return file.includes(`${path.sep}__tests__${path.sep}`) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);
}

function isSourceFile(file) {
  return /\.[cm]?[jt]sx?$/.test(file) && !file.endsWith(".d.ts") && !isTestFile(file);
}

function rel(root, file) {
  return path.relative(root, file);
}

function finding(check, file, message) {
  return { check, file, message };
}

export function importSpecifiers(source) {
  const stripped = stripComments(source);
  const specs = [];
  const patterns = [
    /(?:^|\n)\s*import\s+(?!type\b)[\s\S]*?\sfrom\s*['"]([^'"]+)['"]/g,
    /(?:^|\n)\s*export\s+(?!type\b)[\s\S]*?\sfrom\s*['"]([^'"]+)['"]/g,
    /(?<![\w.])require\(\s*['"]([^'"]+)['"]\s*\)/g,
    /(?<![\w.])import\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    for (const match of stripped.matchAll(re)) specs.push(match[1]);
  }
  return specs;
}

function moduleRoot(specifier) {
  if (specifier.startsWith("node:")) return specifier.slice(5).split("/")[0];
  return specifier.split("/")[0];
}

export function forbiddenModule(specifier) {
  if (specifier.startsWith(".") || specifier.startsWith("@") || specifier.includes("/")) {
    if (!specifier.startsWith("node:")) return null;
  }
  const rootName = moduleRoot(specifier);
  return NODE_BUILTINS.has(rootName) ? rootName : null;
}

function resolveRelative(fromFile, spec) {
  if (!spec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  const stem = base.replace(/\.(tsx?|jsx?|mjs|cjs)$/, "");
  const candidates = [
    base,
    `${stem}.ts`,
    `${stem}.tsx`,
    `${stem}.mjs`,
    `${stem}.js`,
    path.join(base, "index.ts"),
    path.join(stem, "index.ts"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

export function browserGraphViolations(repoRoot) {
  const entry = path.join(repoRoot, "packages/datacollect/src/browser.ts");
  const findings = [];
  if (!fs.existsSync(entry)) {
    return [finding("browser-graph", "packages/datacollect/src/browser.ts", "browser entry is missing")];
  }
  const seen = new Set();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = fs.readFileSync(file, "utf8");
    for (const spec of importSpecifiers(source)) {
      const banned = forbiddenModule(spec);
      if (banned) {
        findings.push(
          finding(
            "browser-graph",
            rel(repoRoot, file),
            `browser entry graph imports Node-only module "${spec}". Use a Web API or keep the import off the browser entry.`,
          ),
        );
      }
      const next = resolveRelative(file, spec);
      if (next) queue.push(next);
    }
  }
  return findings;
}

export function requireViolations(source, file) {
  const stripped = stripComments(source);
  if (!/(?<![\w.])require\s*\(/.test(stripped)) return [];
  return [
    finding(
      "no-require",
      file,
      "use an import statement. require() is not allowed in packages/datacollect/src.",
    ),
  ];
}

export function consoleViolations(source, file) {
  const stripped = stripComments(source);
  if (!/\bconsole\.(log|debug|info)\s*\(/.test(stripped)) return [];
  return [
    finding(
      "no-console",
      file,
      "console.log/debug/info is not allowed in datacollect or backend source. Use createLogger.",
    ),
  ];
}

export function unconditionalSkipViolations(source, file) {
  const stripped = stripComments(source);
  if (!/(?:describe|it|test)\.skip\s*\(|\b(?:xit|xdescribe|xtest)\s*\(/.test(stripped)) return [];
  return [
    finding(
      "no-unconditional-skip",
      file,
      "unconditional describe.skip/it.skip/xit is not allowed. Gate the suite on an environment flag or delete it.",
    ),
  ];
}

export function pullSinceViolations(source, file) {
  const stripped = stripComments(source);
  const findings = [];
  const re = /(?:^|[\n;{])\s*(?:(?:public|private|protected)\s+)?(?:async\s+)?pull\s*\(|(?:^|[\n,{])\s*pull\s*:\s*async\s*\(/g;
  for (const match of stripped.matchAll(re)) {
    const paren = stripped.indexOf("(", match.index);
    const body = extractBraceBody(stripped, paren);
    if (!body) continue;
    if (!/\bsince\b/.test(body)) {
      findings.push(
        finding(
          "pull-since",
          file,
          "pull() must pass since through to the wrapped call. Dropping it re-pulls the full remote set.",
        ),
      );
    }
  }
  return findings;
}

function extractBraceBody(source, parenIndex) {
  let depth = 0;
  let i = parenIndex;
  for (; i < source.length; i++) {
    if (source[i] === "(") depth++;
    else if (source[i] === ")") {
      depth--;
      if (depth === 0) {
        i++;
        break;
      }
    }
  }
  while (i < source.length && source[i] !== "{" && source[i] !== "=" && source[i] !== ";") i++;
  if (source[i] === ";") return null;
  if (source.startsWith("=>", i)) {
    i += 2;
    while (i < source.length && /\s/.test(source[i])) i++;
  }
  if (source[i] !== "{") return null;
  const start = i;
  depth = 0;
  for (; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  return null;
}

export function idbCommitViolations(source, file) {
  const stripped = stripComments(source);
  const findings = [];
  const re = /\n {2}(?:async\s+)?([A-Za-z0-9_]+)\s*\(/g;
  for (const match of stripped.matchAll(re)) {
    const paren = stripped.indexOf("(", match.index);
    const body = extractBraceBody(stripped, paren);
    if (!body) continue;
    if (!/\.(?:put|add|delete|clear|update)\s*\(/.test(body)) continue;
    if (/oncomplete|commitTransaction\s*\(/.test(body)) continue;
    findings.push(
      finding(
        "idb-commit",
        file,
        `${match[1]}() writes through an IDBRequest. Resolve on transaction.oncomplete (commitTransaction).`,
      ),
    );
  }
  return findings;
}

export function piiLogViolations(source, file) {
  const stripped = stripComments(source);
  const findings = [];
  const re = new RegExp(
    String.raw`\b(?:log|logger|console)\s*\.\s*(?:trace|debug|info|warn|error|fatal)\s*\(([\s\S]{0,400}?)\)`,
    "g",
  );
  const needle = new RegExp(
    String.raw`\$\{\s*(?:${PII_NAMES})\b|\{\s*(?:${PII_NAMES})\s*[,}:]|[,(]\s*(?:${PII_NAMES})\s*[,})]`,
  );
  for (const match of stripped.matchAll(re)) {
    if (needle.test(match[1])) {
      findings.push(
        finding(
          "no-pii-log",
          file,
          "log calls must not interpolate beneficiary identifiers (email, phone, name, address, national id). Log a user id or an entity guid.",
        ),
      );
      break;
    }
  }
  return findings;
}

export function trackerIdViolations(source, file) {
  if (/OpenProject\s*#\d+/.test(source) || /#\d{3,}\s*vuln/i.test(source) || /vuln\w*\s+#\d{3,}/i.test(source)) {
    return [
      finding(
        "no-tracker-id",
        file,
        "internal tracker ids do not belong in this public repository. Name the control, or use the public advisory id.",
      ),
    ];
  }
  return [];
}

function rawSqlWindow(source, index) {
  const ticks = source.lastIndexOf("`", index - 1);
  const semi = source.lastIndexOf(";", index - 1);
  const start = Math.max(ticks, semi, 0);
  let end = source.length;
  const nextTick = source.indexOf("`", index);
  const nextSemi = source.indexOf(";", index);
  if (nextTick !== -1) end = Math.min(end, nextTick);
  if (nextSemi !== -1) end = Math.min(end, nextSemi);
  return source.slice(start, end);
}

export function tenantFilterViolations(source, file) {
  const stripped = stripComments(source);
  const findings = [];
  const sqlRe = /\b(?:from|join|update|into|delete\s+from)\s+(?:public\.)?(entities|events)\b/gi;
  for (const match of stripped.matchAll(sqlRe)) {
    const window = rawSqlWindow(stripped, match.index);
    if (!/tenant_id|tenantId/.test(window)) {
      findings.push(
        finding(
          "tenant-filter",
          file,
          `SQL touches ${match[1]} without a tenant filter in the same statement.`,
        ),
      );
    }
  }
  const drizzleRe = /\.(?:from|delete|update|insert)\(\s*(entities|events)\b/g;
  for (const match of stripped.matchAll(drizzleRe)) {
    const window = statementSpan(stripped, match.index);
    if (!/tenant_id|tenantId/.test(window)) {
      findings.push(
        finding(
          "tenant-filter",
          file,
          `query on ${match[1]} does not mention a tenant filter before the statement ends.`,
        ),
      );
    }
  }
  return findings;
}

function statementSpan(source, start) {
  let depth = 0;
  for (let i = start; i < source.length && i < start + 2500; i++) {
    const ch = source[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === ";" && depth === 0) return source.slice(start, i);
  }
  return source.slice(start, start + 2500);
}

export function packageBoundaryViolations(packageJson) {
  const banned = [
    "@idpass/data-collect-backend",
    "@idpass/data-collect-admin",
    "@idpass/data-collect-mobile",
    "@idpass/data-collect-web",
    "express",
  ];
  const deps = {
    ...packageJson.dependencies,
    ...packageJson.devDependencies,
    ...packageJson.peerDependencies,
  };
  return banned
    .filter((name) => Object.prototype.hasOwnProperty.call(deps, name))
    .map((name) =>
      finding(
        "package-boundary",
        "packages/datacollect/package.json",
        `datacollect must not depend on ${name}. Apps depend on the library, not the other way around.`,
      ),
    );
}

export function crossPackageImportViolations(source, file, repoRoot) {
  const findings = [];
  const packageDir = packageDirOf(file, repoRoot);
  if (!packageDir) return findings;
  for (const spec of importSpecifiers(source)) {
    const resolved = resolveRelative(file, spec);
    if (!resolved) continue;
    if (resolved.startsWith(`${packageDir}${path.sep}`) || resolved === packageDir) continue;
    findings.push(
      finding(
        "cross-package-import",
        rel(repoRoot, file),
        `relative import "${spec}" leaves this package. Import the workspace package by name.`,
      ),
    );
  }
  return findings;
}

function packageDirOf(file, repoRoot) {
  const packagesDir = path.join(repoRoot, "packages");
  const relPath = path.relative(packagesDir, file);
  if (relPath.startsWith("..") || path.isAbsolute(relPath)) return null;
  const name = relPath.split(path.sep)[0];
  if (!name) return null;
  return path.join(packagesDir, name);
}

export function packageManagerViolations(source, file) {
  if (/(^|[\s;&|`(])(npm|npx)(\s|$)/.test(source)) {
    return [
      finding(
        "pnpm-only",
        file,
        "use pnpm. npm and npx are not allowed in hooks or root scripts.",
      ),
    ];
  }
  return [];
}

export function checkCommitMessage(raw) {
  const text = raw
    .split(/\r?\n/)
    .filter((line) => !line.startsWith("#"))
    .join("\n")
    .trim();
  if (text.startsWith("Merge ") || text.startsWith("Revert ")) return [];
  const [subject, ...rest] = text.split(/\r?\n/);
  const errors = [];
  if (rest.join("\n").trim().length > 0) {
    errors.push("Commit message must be a single line.");
  }
  const subjectRe = new RegExp(`^(?:${COMMIT_TYPES})(?:\\([a-z0-9._/-]+\\))?: [^ ].+`);
  if (!subjectRe.test(subject)) {
    errors.push(
      "Commit message must be a conventional commit: type(scope): subject.",
    );
  }
  if (/\p{Extended_Pictographic}/u.test(subject)) {
    errors.push("Commit message must not contain emoji.");
  }
  if (/OpenProject\s*#\d+/.test(text) || /#\d{3,}\s*vuln/i.test(text) || /vuln\w*\s+#\d{3,}/i.test(text)) {
    errors.push("Commit message must not include an internal tracker id.");
  }
  return errors;
}

function read(file) {
  return fs.readFileSync(file, "utf8");
}

export function checkRepo(repoRoot) {
  const findings = [];
  findings.push(...browserGraphViolations(repoRoot));

  const datacollectSrc = path.join(repoRoot, "packages/datacollect/src");
  const backendSrc = path.join(repoRoot, "packages/backend/src");
  const packageFiles = walk(path.join(repoRoot, "packages"), isSourceFile);

  for (const file of walk(datacollectSrc, isSourceFile)) {
    const source = read(file);
    findings.push(...requireViolations(source, rel(repoRoot, file)));
    findings.push(...crossPackageImportViolations(source, file, repoRoot));
  }
  for (const file of walk(backendSrc, isSourceFile)) {
    findings.push(...crossPackageImportViolations(read(file), file, repoRoot));
  }

  const consoleRoots = [datacollectSrc, backendSrc];
  for (const root of consoleRoots) {
    for (const file of walk(root, (full) => isSourceFile(full) && !full.endsWith(`${path.sep}migrate.ts`))) {
      findings.push(...consoleViolations(read(file), rel(repoRoot, file)));
    }
  }

  for (const file of walk(path.join(repoRoot, "packages"), (full) => isTestFile(full) && /\.[cm]?[jt]sx?$/.test(full))) {
    findings.push(...unconditionalSkipViolations(read(file), rel(repoRoot, file)));
  }

  for (const file of packageFiles) {
    const source = read(file);
    findings.push(...pullSinceViolations(source, rel(repoRoot, file)));
    findings.push(...piiLogViolations(source, rel(repoRoot, file)));
    findings.push(...tenantFilterViolations(source, rel(repoRoot, file)));
  }

  for (const file of walk(datacollectSrc, (full) => /IndexedDb.*StorageAdapter\.ts$/.test(full))) {
    findings.push(...idbCommitViolations(read(file), rel(repoRoot, file)));
  }

  const datacollectPkg = JSON.parse(read(path.join(repoRoot, "packages/datacollect/package.json")));
  findings.push(...packageBoundaryViolations(datacollectPkg));

  for (const root of [path.join(repoRoot, "packages"), path.join(repoRoot, "scripts")]) {
    for (const file of walk(root, (full) => /\.[cm]?[jt]sx?$/.test(full) && !full.endsWith(".d.ts"))) {
      findings.push(...trackerIdViolations(read(file), rel(repoRoot, file)));
    }
  }

  const hookDir = path.join(repoRoot, ".husky");
  if (fs.existsSync(hookDir)) {
    for (const entry of fs.readdirSync(hookDir)) {
      if (entry === "_" || entry.startsWith(".")) continue;
      const file = path.join(hookDir, entry);
      if (fs.statSync(file).isFile()) findings.push(...packageManagerViolations(read(file), rel(repoRoot, file)));
    }
  }
  const setupHusky = path.join(repoRoot, "scripts/setup-husky.sh");
  if (fs.existsSync(setupHusky)) {
    findings.push(...packageManagerViolations(read(setupHusky), "scripts/setup-husky.sh"));
  }
  const rootPkg = JSON.parse(read(path.join(repoRoot, "package.json")));
  for (const [scriptName, command] of Object.entries(rootPkg.scripts ?? {})) {
    findings.push(...packageManagerViolations(String(command), `package.json#scripts.${scriptName}`));
  }

  return findings;
}

function main() {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  if (process.argv[2] === "--commit-msg") {
    const text = fs.readFileSync(process.argv[3], "utf8");
    const errors = checkCommitMessage(text);
    if (errors.length > 0) {
      for (const error of errors) console.error(error);
      process.exit(1);
    }
    process.exit(0);
  }
  const findings = checkRepo(repoRoot);
  if (findings.length > 0) {
    for (const item of findings) console.error(`${item.check}: ${item.file}: ${item.message}`);
    process.exit(1);
  }
  console.log("invariants ok");
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  main();
}
