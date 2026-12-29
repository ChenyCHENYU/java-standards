"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { buildJavaSetupPlan, applyJavaSetupPlan } = require("../lib/java-setup");
const pkg = require("../package.json");

const source = path.resolve(__dirname, "..");
const cli = "bin/java-standards.js";
const settings = "quality-tools/java-standards.json";
const rules = ".github/java-quality";
const init = ["init", "--scopes", "base", "--hook"];
const customHook = "#!/bin/sh\necho unexpected > hook-ran\nexit 17\n";
const coordinates =
  "<groupId>local.example</groupId><artifactId>sample</artifactId><version>1</version>";
const pom = (body = "") =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<project xmlns="http://maven.apache.org/POM/4.0.0">',
    "  <modelVersion>4.0.0</modelVersion>",
    "  " + coordinates,
    "  " + body,
    "</project>",
    "",
  ].join("\r\n");

function project(t) {
  const tmp = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "java-setup-")),
  );
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "sample app");
  fs.mkdirSync(root);
  // Never inherit a caller's Git repository, index, template or hook settings.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
  );
  Object.assign(env, {
    HOME: tmp,
    USERPROFILE: tmp,
    XDG_CONFIG_HOME: tmp,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(tmp, "gitconfig"),
  });
  const full = (rel) => path.join(root, rel);
  const exists = (rel) => fs.existsSync(full(rel));
  const read = (rel) => fs.readFileSync(full(rel), "utf8");
  const put = (rel, data, mode) => {
    fs.mkdirSync(path.dirname(full(rel)), { recursive: true });
    fs.writeFileSync(full(rel), data, { mode });
  };
  const run = (cmd, args, status) => {
    const call = spawnSync(cmd, args, {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 15000,
    });
    assert.ifError(call.error);
    assert.equal(
      call.status,
      status,
      [args.join(" "), call.stdout, call.stderr].join("\n"),
    );
    return call;
  };
  const git = (args, status = 0) => run("git", args, status);
  const command = (args, status = 0) => {
    const response = run(
      process.execPath,
      [path.join(source, cli), ...args, "--json"],
      status,
    );
    const result = JSON.parse(response.stdout);
    assert.equal(result.ok, status === 0);
    return result;
  };
  const apply = (args, plan = command(args)) => {
    const result = command([
      ...args,
      "--confirm",
      "--plan-hash",
      plan.planHash,
    ]);
    assert.equal(result.state, "applied");
    assert.deepEqual(
      result.applied.map((item) => item.rel),
      plan.actions.map((item) => item.rel),
    );
    return result;
  };
  const install = (dir = "quality-tools") => {
    const dest = path.posix.join(dir, "node_modules", pkg.name);
    for (const name of ["package.json", "bin", "lib", "assets", "files"]) {
      fs.cpSync(path.join(source, name), full(dest + "/" + name), {
        recursive: true,
        filter: (file) => !fs.lstatSync(file).isSymbolicLink(),
      });
    }
    assert.equal(fs.realpathSync(full(dest)), full(dest));
    return dest;
  };
  const hooksPath = (status = 0) =>
    git(["config", "--local", "--get", "core.hooksPath"], status).stdout.trim();
  git(["init", "--quiet", "--template=", "--initial-branch=main"]);
  put("pom.xml", pom());
  return {
    root,
    full,
    exists,
    read,
    put,
    git,
    command,
    apply,
    install,
    hooksPath,
  };
}

test("init 的只读预览、确认参数和计划摘要保护已有文件", (t) => {
  const p = project(t);
  const plan = p.command(init);
  assert.equal(plan.kind, "java-setup");
  assert.match(plan.planHash, /^[a-f0-9]{64}$/);
  assert.equal(plan.planHash, p.command(init).planHash);
  assert.deepEqual(plan.modules, ["."]);
  assert.deepEqual(plan.scopes, ["base"]);
  assert.ok(plan.actions.every((entry) => !("content" in entry)));
  assert.ok(
    plan.actions.some(
      (entry) => entry.rel === "pom.xml" && entry.action === "update",
    ),
  );
  for (const file of [
    settings,
    ".githooks/pre-commit",
    ".githooks/commit-msg",
    rules + "/check.cjs",
  ]) {
    assert.ok(
      plan.actions.some(
        (entry) => entry.rel === file && entry.action === "add",
      ),
      file,
    );
  }
  for (const extra of [["--confirm"], ["--plan-hash", plan.planHash]]) {
    assert.match(
      p.command([...init, ...extra], 2).errors[0],
      /--confirm.*--plan-hash/,
    );
  }
  assert.equal(p.read("pom.xml"), pom());
  const revised = pom("<name>用户修改</name>");
  p.put("pom.xml", revised);
  const stale = p.command(
    [...init, "--confirm", "--plan-hash", plan.planHash],
    1,
  );
  assert.equal(stale.reason, "plan-hash-mismatch");
  assert.deepEqual(stale.applied, []);
  assert.equal(p.read("pom.xml"), revised);
  assert.deepEqual(fs.readdirSync(p.root).sort(), [".git", "pom.xml"]);
  assert.equal(p.hooksPath(1), "");
  p.apply(init);
  assert.ok(p.read("pom.xml").includes("<name>用户修改</name>"));
  assert.deepEqual(JSON.parse(p.read(settings)), {
    schemaVersion: 1,
    scopes: ["base"],
    branchCheck: false,
  });
  assert.equal(p.hooksPath(1), "");
});

test("doctor 先报告缺项，复制本地安装后分开验证脚本生成、启用和真实 Git 钩子", (t) => {
  const p = project(t);
  const missing = p.command(["doctor", "--hook"], 2);
  assert.deepEqual(missing.errors.map((item) => item.section).sort(), [
    "hook",
    "project",
    "tool",
  ]);
  assert.equal(missing.hookExecuted, false);
  assert.equal(missing.sourceChecked, false);
  assert.deepEqual(fs.readdirSync(p.root).sort(), [".git", "pom.xml"]);
  const installed = p.install();
  p.apply(init);
  const inactive = p.command(["doctor"]);
  assert.equal(inactive.local.path, installed + "/" + cli);
  assert.equal(inactive.local.version, pkg.version);
  assert.equal(inactive.hook.active, false);
  assert.equal(p.command(["doctor", "--hook"], 2).hook.status, "inactive");
  assert.equal(p.command(["hooks", "enable"]).status, "preview");
  assert.equal(p.hooksPath(1), "");
  assert.equal(p.command(["hooks", "enable", "--confirm"]).status, "active");
  assert.equal(p.hooksPath(), ".githooks");
  assert.equal(p.command(["hooks", "enable", "--confirm"]).status, "active");
  const active = p.command(["doctor", "--hook"]);
  assert.equal(active.hook.active, true);
  assert.equal(active.hookExecuted, false);
  assert.equal(active.hook.path, ".githooks/pre-commit");
  assert.match(active.hook.commitMsgSha256, /^[a-f0-9]{64}$/);

  // With no staged Java files the hook must skip Maven but check the staged configuration.
  p.git(["add", "--", "pom.xml", rules, settings]);
  p.git(["hook", "run", "pre-commit"]);
  const message = ["hook", "run", "commit-msg", "--", "message.txt"];
  p.put("message.txt", "feat(base): 增加服务状态查询\n");
  p.git(message);
  p.put("message.txt", "feat(other): 未登记模块\n");
  assert.match(p.git(message, 1).stderr, /未登记/);
  p.put(".githooks/commit-msg", customHook);
  assert.equal(p.command(["doctor", "--hook"], 2).hook.active, false);
  assert.equal(p.command(["update", "--hook"], 1).reason, "hook-conflict");
  assert.equal(p.read(".githooks/commit-msg"), customHook);
  assert.equal(p.exists("hook-ran"), false);
});

test("外部 CLI 静态诊断拦截本地安装中缺失的提交校验器，修复后钩子可用", (t) => {
  const p = project(t);
  const module = p.install() + "/lib/git-policy.js";
  p.apply(init);
  p.command(["hooks", "enable", "--confirm"]);
  const original = p.read(module);
  fs.unlinkSync(p.full(module));
  const broken = p.command(["doctor", "--hook"], 2);
  assert.equal(broken.local, null);
  assert.equal(broken.hookExecuted, false);
  assert.ok(
    broken.errors.some(
      (issue) =>
        issue.section === "tool" && issue.message.includes("git-policy.js"),
    ),
  );
  assert.equal(p.exists(module), false);
  p.put(module, original);
  assert.equal(p.command(["doctor", "--hook"]).status, "pass");
  p.put("message.txt", "fix(base): 修复服务状态查询\n");
  p.git(["hook", "run", "commit-msg", "--", "message.txt"]);
});

test("update 只补缺失文件，重跑无差异，保留原 profile、换行、编辑器和已登记模块", (t) => {
  const p = project(t);
  const existing =
    "<profile><id>customer</id><properties><x>1</x></properties></profile>";
  p.put(
    "pom.xml",
    pom("<!-- <profiles/> -->\r\n  <profiles>" + existing + "</profiles>"),
  );
  p.put(".editorconfig", "root=true\n[*]\nindent_size=3\n");
  p.put(rules + "/IDEA.md", "原有工程约定\n");
  const applied = p.apply(init);
  assert.ok(applied.warnings.some((line) => line.includes(".editorconfig")));
  assert.equal(p.read(".editorconfig"), "root=true\n[*]\nindent_size=3\n");
  assert.equal(p.read(rules + "/IDEA.md"), "原有工程约定\n");
  const integrated = p.read("pom.xml");
  assert.ok(integrated.includes(existing));
  assert.doesNotMatch(integrated, /(?<!\r)\n/);
  for (const name of applied.profiles)
    assert.equal(integrated.split("<id>" + name + "</id>").length, 2);
  assert.deepEqual(p.apply(init).applied, []);
  const update = ["update", "--hook"];
  assert.deepEqual(p.command(update).actions, []);
  const missing = [
    rules + "/spotbugs/spotbugs-exclude.xml",
    ".githooks/commit-msg",
  ];
  const contents = missing.map(p.read);
  for (const rel of missing) fs.unlinkSync(p.full(rel));
  const rejected = p.command([...update, "--scopes", "other"], 1);
  assert.equal(rejected.reason, "scope-conflict");
  assert.ok(missing.every((rel) => !p.exists(rel)));
  const plan = p.command(update);
  assert.deepEqual(
    plan.actions.map((entry) => entry.rel).sort(),
    [...missing].sort(),
  );
  p.apply(update, plan);
  assert.deepEqual(missing.map(p.read), contents);
  assert.deepEqual(p.command(update).actions, []);
  assert.deepEqual(JSON.parse(p.read(settings)).scopes, ["base"]);
  assert.equal(p.read("pom.xml"), integrated);
  p.put(missing[0], "<FindBugsFilter/>\n");
  assert.equal(p.command(update, 1).reason, "asset-conflict");
  assert.equal(p.read(missing[0]), "<FindBugsFilter/>\n");
});

test("已有自定义路径或同名钩子时不覆盖、不执行、不修改现有 hooksPath", (t) => {
  for (const [dir, name, configured] of [
    [".githooks", "pre-commit", false],
    [".githooks", "commit-msg", false],
    [".husky", "pre-commit", true],
    ["scripts/quality/git-hooks", "pre-commit", true],
  ]) {
    const p = project(t);
    const file = dir + "/" + name;
    p.put(file, customHook, 0o755);
    if (configured) p.git(["config", "--local", "core.hooksPath", dir]);
    assert.equal(p.command(init, 1).reason, "hook-conflict");
    assert.equal(p.read("pom.xml"), pom());
    assert.equal(p.exists(settings), false);
    assert.equal(p.exists(".github"), false);
    assert.equal(p.read(file), customHook);
    assert.equal(p.hooksPath(configured ? 0 : 1), configured ? dir : "");
    assert.equal(p.exists("hook-ran"), false);
  }
});

test("已有其他活动脚本或拟激活目录含额外脚本时，切换被阻止且自定义脚本不执行", (t) => {
  const p = project(t);
  p.install(".");
  p.apply(init);
  for (const file of [".git/hooks/pre-commit", ".githooks/pre-push"]) {
    p.put(file, customHook, 0o755);
    const result = p.command(["hooks", "enable", "--confirm"], 2);
    assert.match(result.errors[0], /已有其他 Git 钩子/);
    assert.equal(p.read(file), customHook);
    assert.equal(p.exists("hook-ran"), false);
    assert.equal(p.hooksPath(1), "");
    fs.unlinkSync(p.full(file));
  }
  p.git(["config", "--local", "core.hooksPath", ".team"]);
  p.put(".team/pre-commit", customHook, 0o755);
  assert.equal(p.command(["doctor"]).hook.status, "custom");
  assert.equal(
    p.command(["hooks", "enable", "--confirm"], 1).reason,
    "hook-conflict",
  );
  assert.equal(p.hooksPath(), ".team");
  assert.equal(p.exists("hook-ran"), false);
});

test("无钩子接入不改动现有入口，诊断按实际解析顺序报告本地安装版本和内容漂移", (t) => {
  const p = project(t);
  const fallback = p.install(".");
  p.git(["config", "--local", "core.hooksPath", ".team"]);
  p.put(".team/pre-commit", customHook, 0o755);
  p.apply(["init"]);
  assert.equal(p.command(["doctor"]).local.path, fallback + "/" + cli);
  assert.equal(p.exists(settings), false);
  assert.equal(p.exists(".githooks"), false);
  const first = p.install();
  const metadata = first + "/package.json";
  p.put(metadata, JSON.stringify({ ...pkg, version: "0.0.0" }));
  const mismatch = p.command(["doctor"], 2);
  assert.equal(mismatch.local, null);
  assert.ok(
    mismatch.errors.some(
      (issue) => issue.section === "tool" && /版本/.test(issue.message),
    ),
  );
  p.put(metadata, JSON.stringify(pkg));
  p.put(first + "/" + cli, "throw Error('诊断不应执行本地 CLI');\n");
  const changed = p.command(["doctor"], 2);
  assert.ok(
    changed.errors.some(
      (issue) => issue.section === "tool" && issue.message.includes(cli),
    ),
  );
  assert.equal(p.hooksPath(), ".team");
  assert.equal(p.read(".team/pre-commit"), customHook);
  assert.equal(p.exists("hook-ran"), false);
});

test("多模块校验继承关系、同名 profile 和重复路径，未确认的子模块保持原样", (t) => {
  const p = project(t);
  const parent = pom(
    "<packaging>pom</packaging><modules><module>service</module></modules>",
  );
  const child =
    "<project><modelVersion>4.0.0</modelVersion><parent>" +
    coordinates +
    "</parent><artifactId>service</artifactId></project>";
  p.put("pom.xml", parent);
  p.put("service/pom.xml", pom());
  assert.equal(p.command(init, 1).reason, "unverified-inheritance");
  p.put(
    "service/pom.xml",
    child.replace(
      "</project>",
      "<profiles><profile><id>wl-quality</id></profile></profiles></project>",
    ),
  );
  assert.equal(p.command(init, 1).reason, "profile-conflict");
  p.put("service/pom.xml", child);
  p.put(
    "pom.xml",
    parent.replace("</modules>", "<module>service/pom.xml</module></modules>"),
  );
  assert.equal(p.command(init, 1).reason, "invalid-maven-project");
  p.put("pom.xml", parent);
  const plan = p.command(init);
  assert.deepEqual(plan.modules, [".", "service"]);
  p.put("service/pom.xml", child + "\n");
  assert.equal(
    p.command([...init, "--confirm", "--plan-hash", plan.planHash], 1).reason,
    "plan-hash-mismatch",
  );
  assert.equal(p.read("pom.xml"), parent);
  p.install();
  p.apply(init);
  assert.equal(p.read("service/pom.xml"), child + "\n");
  assert.deepEqual(p.command(["doctor"]).modules, [".", "service"]);
});

test("受管文件写入中断时回滚根 POM 和已经创建的文件及目录", (t) => {
  const p = project(t);
  const plan = buildJavaSetupPlan(p.root, { scopes: ["base"] });
  assert.equal(plan.ok, true);
  const link = fs.linkSync;
  t.mock.method(fs, "linkSync", (from, to) => {
    if (to === p.full(rules + "/pmd/pmd-ruleset.xml"))
      throw new Error("模拟写入中断");
    return link(from, to);
  });
  const result = applyJavaSetupPlan(plan, {
    confirm: true,
    planHash: plan.planHash,
  });
  assert.equal(result.reason, "write-failed-rolled-back");
  assert.equal(result.rolledBack, true);
  assert.deepEqual(result.unresolved, []);
  assert.equal(p.read("pom.xml"), pom());
  assert.deepEqual(fs.readdirSync(p.root).sort(), [".git", "pom.xml"]);
});
