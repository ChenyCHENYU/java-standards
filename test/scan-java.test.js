"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { buildJavaSetupPlan, applyJavaSetupPlan } = require("../lib/java-setup");
const { checkJava, indexSnapshot } = require("../lib/java-check");
const {
  policy,
  sourceConfiguration,
  groupFindings,
  readFindings,
} = require("../lib/java-scan");
const { stagedAdvice } = require("../lib/java-advice");
const { parseXml } = require("../lib/java-report-xml");

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "java check "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function put(root, rel, content) {
  fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
}

test("在无提交的仓库按 Git 对象读取暂存内容，拦截额外源码和工程配置漂移", (t) => {
  // An enclosing hook may set GIT_INDEX_FILE or GIT_DIR. Neither should
  // be inherited by the isolated test repository.
  const inherited = process.env;
  process.env = Object.fromEntries(
    Object.entries(inherited).filter(([name]) => !/^GIT_/i.test(name)),
  );
  t.after(() => {
    process.env = inherited;
  });
  const root = temporaryRoot(t);
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_CONFIG_GLOBAL = path.join(root, "unused-gitconfig");
  const git = (...args) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git("init", "-q", "--template=");
  put(
    root,
    "pom.xml",
    "<project><modelVersion>4.0.0</modelVersion><groupId>sample</groupId><artifactId>demo</artifactId><version>1</version></project>",
  );
  const plan = buildJavaSetupPlan(root);
  assert.equal(
    applyJavaSetupPlan(plan, { planHash: plan.planHash, confirm: true }).ok,
    true,
  );
  assert.equal(checkJava(root).status, "invalid");
  git("add", ".");
  assert.equal(checkJava(root, { staged: true }).status, "skipped");
  const file = "src/main/java/demo/Item.java";
  put(root, file, "class Before {}");
  git("add", file);
  put(root, file, "class After {}");
  const snapshot = indexSnapshot(
    root,
    ["."],
    Object.keys(sourceConfiguration().files),
  );
  assert.deepEqual(snapshot.files, [file]);
  assert.equal(snapshot.read(file), "class Before {}");
  assert.equal(
    fs.readFileSync(path.join(root, file), "utf8"),
    "class After {}",
  );
  put(root, "other/Wrong.java", "class Wrong {}");
  git("add", "other/Wrong.java");
  assert.match(
    checkJava(root, { staged: true }).reason,
    /不在已登记的 Maven 源目录/,
  );
  fs.appendFileSync(path.join(root, "pom.xml"), "\n");
  assert.match(
    checkJava(root, { staged: true }).reason,
    /暂存区与工作区不一致/,
  );
});

test("阻断清单与启用的 Checkstyle 和 PMD 规则一一对应，包含测试源码", () => {
  const { files, pom } = sourceConfiguration();
  const xml = Object.values(files).join("\n");
  for (const entry of policy.rules) {
    if (entry.format === "checkstyle")
      assert.ok(xml.includes('module name="' + entry.rule + '"'));
    if (entry.format === "pmd")
      assert.ok(xml.includes(".xml/" + entry.rule + '"'));
  }
  assert.ok(
    pom.includes("<includeTests>true") &&
      pom.includes("<includeTestSourceDirectory>true"),
  );
});

test("拒绝坏报告、错误版本、配置失效、没有实际检测到的对照样例", (t) => {
  for (const xml of [
    "<a></b>",
    "<!DOCTYPE a><a/>",
    "<a>&unknown;</a>",
    '<a name="a" name="b"/>',
  ]) {
    assert.throws(() => parseXml(xml));
  }
  const root = temporaryRoot(t);
  put(root, "target/checkstyle-result.xml", '<checkstyle version="9.3"/>');
  put(root, "target/pmd.xml", '<pmd version="7.17.0"><configerror/></pmd>');
  assert.throws(() => readFindings(root, new Map()), /失效/);
  put(root, "target/pmd.xml", '<pmd version="7.17.0"/>');
  assert.throws(() => readFindings(root, new Map()), /未命中/);
  put(root, "target/pmd.xml", '<pmd version="6.55.0"/>');
  assert.throws(() => readFindings(root, new Map()), /版本/);
});

test("同一行的方法长度只提示一次，保留两条原始规则和实测行数", () => {
  const at = { file: "Demo.java", line: 9, family: "method-length" };
  const local = {
    ...at, rule: "B10", tool: "local", severity: "error",
    message: "方法 count() 共 81 行，超过 80 行硬上限",
  };
  const cs = {
    ...at, rule: "MethodLength", tool: "checkstyle", severity: "warning",
  };
  for (const findings of [[cs, local], [local, cs]]) {
    const advice = stagedAdvice({
      scope: "staged", findings, groups: groupFindings(findings),
    });
    assert.deepEqual(advice.summary, { groups: 1, raw: 2, blockingGroups: 1 });
    assert.match(advice.source[0].suggestion, /81 行.*80 行.*职责/);
    assert.deepEqual(advice.source[0].sources.sort(), [
      "checkstyle/MethodLength",
      "local/B10",
    ]);
  }
});

test("修复建议归并同一位置的同类问题，同时保留原始来源和最高等级", () => {
  const hit = {
    file: "demo/Item.java",
    line: 5,
    family: "unused-imports",
    severity: "warning",
    tool: "checkstyle",
    rule: "UnusedImports",
  };
  const findings = [
    hit,
    { ...hit, tool: "pmd", rule: "UnnecessaryImport", severity: "error" },
    {
      ...hit,
      family: "local/B13",
      tool: "local",
      rule: "B13",
      severity: "error",
      line: 7,
    },
  ];
  const groups = groupFindings(findings);
  const advice = stagedAdvice({
    scope: "staged",
    status: "blocked",
    ok: false,
    groups,
    findings,
  });
  assert.equal(advice.mutated, false);
  assert.deepEqual(advice.summary, { groups: 2, raw: 3, blockingGroups: 2 });
  assert.deepEqual(advice.source[0].sources, [
    "checkstyle/UnusedImports",
    "pmd/UnnecessaryImport",
  ]);
  assert.match(advice.source[1].suggestion, /Redis/);
  assert.throws(
    () => stagedAdvice({ scope: "sources", groups, findings }),
    /暂存/,
  );
});
