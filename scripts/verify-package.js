"use strict";

// Exercise ONLY the packed consumer interface. No commit, push or user config.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const pkg = require("../package.json");
const project = path.resolve(__dirname, "..");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "java-standards-consumer-"));
const cwd = path.join(temp, "maven demo");
fs.mkdirSync(cwd);
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_NOSYSTEM: "1",
};
for (const key of [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
])
  delete env[key];
function run(command, args, status = 0, location = cwd) {
  const result = spawnSync(command, args, {
    cwd: location,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 240000,
  });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    status,
    [command, ...args, result.stdout, result.stderr].join(" "),
  );
  return result.stdout;
}
const git = (...args) => run("git", args);
const js =
  "quality-tools/node_modules/@robot-admin/java-standards/bin/java-standards.js";
const invoke = (...args) => run(process.execPath, [js, ...args]);
function verify() {
  const [pack] = JSON.parse(
    run(
      "npm",
      ["pack", "--json", "--ignore-scripts", "--pack-destination", temp],
      0,
      project,
    ),
  );
  assert.equal(pack.name, pkg.name);
  assert.equal(pack.version, pkg.version);
  const files = pack.files.map((f) => f.path);
  for (const entry of files) {
    assert.match(
      entry,
      /^(?:(?:lib|files|assets|docs|bin)\/|(?:package\.json|(?:README|CHANGELOG|THIRD_PARTY_NOTICES)\.md)$)/,
    );
    assert.doesNotMatch(
      entry,
      /(^|\/)(?:node_modules|\.env|\.npmrc|tests?|\.git|\.DS_Store)(\/|$)|\.(?:tgz|pem|log|key)$/,
    );
  }
  for (const file of [
    pkg.bin["java-standards"],
    "files/.githooks/pre-commit",
    "files/.githooks/commit-msg",
    "assets/java-blocking-rules.json",
    "THIRD_PARTY_NOTICES.md",
    "docs/scan.md",
    "docs/git.md",
  ])
    assert.ok(files.includes(file), file);
  git("init", "--quiet", "--template=", "--initial-branch=dev-123-base");
  const source = "src/main/java/sample/Check.java";
  const write = (file, data) => fs.writeFileSync(path.join(cwd, file), data);
  const good =
    "package sample;\n\nfinal class Check {\n    boolean valid(String s) {\n        return s != null && !s.isEmpty();\n    }\n}\n";
  fs.mkdirSync(path.dirname(path.join(cwd, source)), { recursive: true });
  write(source, good);
  write(
    "pom.xml",
    '<project xmlns="http://maven.apache.org/POM/4.0.0">\n  <modelVersion>4.0.0</modelVersion>\n  <groupId>sample</groupId>\n  <artifactId>demo</artifactId>\n  <version>1.0.0</version>\n</project>\n',
  );
  run("npm", [
    "install",
    "--prefix",
    "quality-tools",
    "--offline",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    "--save-dev",
    "--save-exact",
    path.join(temp, pack.filename),
  ]);
  assert.equal(invoke("--version").trim(), pkg.version);
  const lock = JSON.parse(
    fs.readFileSync(path.join(cwd, "quality-tools/package-lock.json")),
  );
  assert.deepEqual(Object.keys(lock.packages).filter(Boolean), [
    "node_modules/" + pkg.name,
  ]);
  const init = ["init", "--hook", "--scopes", "base", "--json"];
  const plan = JSON.parse(invoke(...init));
  assert.ok(plan.ok && plan.planHash && plan.actions.length);
  assert.ok(
    JSON.parse(invoke(...init, "--confirm", "--plan-hash", plan.planHash)).ok,
  );
  assert.deepEqual(JSON.parse(invoke(...init)).actions, []);
  invoke("hooks", "enable", "--confirm");
  invoke("doctor", "--hook");
  const report = JSON.parse(invoke("validate", "--json"));
  assert.ok(report.ok && report.coverage.scanComplete);
  const msg = path.join(temp, "message");
  fs.writeFileSync(msg, "feat(base): 新增校验\n");
  git("hook", "run", "commit-msg", "--", msg);
  fs.writeFileSync(msg, "feat(unregistered): 拒绝未登记模块\n");
  run("git", ["hook", "run", "commit-msg", "--", msg], 1);
  console.log(
    "PASS npm archive, isolated install, init, repeat preview, doctor, validate, commit-msg",
    pack.integrity,
  );
  if (!process.argv.includes("--maven")) return;
  invoke("prepare");
  write(
    source,
    good.replace(
      "return s != null && !s.isEmpty();",
      'if (s != null || !s.isEmpty()) return s == "yes";\n        return false;',
    ),
  );
  git(
    "add",
    "pom.xml",
    ".githooks",
    ".github",
    "quality-tools/java-standards.json",
    source,
  );
  const index = git("ls-files", "--stage");
  write(source, good);
  run("git", ["hook", "run", "pre-commit"], 1);
  const advice = JSON.parse(run(process.execPath, [js, "advise", "--json"], 1));
  assert.ok(!advice.ok && JSON.stringify(advice).includes("Check.java"));
  assert.equal(git("ls-files", "--stage"), index);
  assert.equal(fs.readFileSync(path.join(cwd, source), "utf8"), good);
  git("add", source);
  git("hook", "run", "pre-commit");
  console.log(
    "PASS Maven offline preflight and staged snapshot, rejection, advice, restage and acceptance",
  );
}
try {
  verify();
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
