"use strict";

const fs = require("node:fs");
const path = require("node:path");
const rules = require("./rules.json");
const { catalog, contractRoots, mapperPolicies } = require("./data-policy");
const {
  checkJavaFile,
  checkMapper,
  checkProject,
  issue,
  policy,
} = require("./checks");
const {
  checkManagedVersions,
  checkExtensionBeans,
  checkDatabaseReferences,
} = require("./project");
const { createTransactionIndex } = require("./java-transactions");
const { maskJava } = require("./java-source");
const { version } = require("../../package.json");

const ignored = new Set([".git", ".gradle", ".idea", ".mvn", "node_modules"]);
const artifacts = new Set(["target", "build", "out"]);
// Only generated repair plans at the project root. Keep similarly named
// application modules and ordinary directories in the input set.
const repairSnapshot =
  /^quality-reports\/repair\/snapshots\/FP-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const mapper = /(?:^|\/)mapper\/.*\.xml$|Mapper\.xml$/i;
const spec = /(?:^|\/)docs\/db-spec\/[^/]+\.json$/;
const maxBytes = 2 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

function selected(file) {
  return (
    file.endsWith(".java") ||
    mapper.test(file) ||
    spec.test(file) ||
    /(?:^|\/)pom\.xml$|\.(?:ya?ml|properties|sql)$/i.test(file)
  );
}

// Read fresh bytes per invocation. Never follow links, silently drop invalid
// inputs, or count the package's example LayerRulesTest as application code.
function readSources(root, diagnostics) {
  const contents = new Map();
  const excludedRepairSnapshots = [];
  let discoveredFiles = 0;
  let loadedBytes = 0;
  const jsonFiles = [];
  function visit(rel, contract = false) {
    const file = path.join(root, rel);
    try {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) {
        diagnostics.push({
          file: rel,
          message: "未跟随符号链接，无法证明扫描范围完整",
        });
        return;
      }
      if (stat.isDirectory()) {
        if (repairSnapshot.test(rel)) {
          excludedRepairSnapshots.push(rel);
          return;
        }
        for (const name of fs.readdirSync(file).sort()) {
          if (
            ignored.has(name) ||
            (artifacts.has(name) && !/(?:^|\/)src(?:\/|$)/.test(rel))
          )
            continue;
          const child = rel === "." ? name : rel + "/" + name;
          if (child === ".github/java-quality") continue;
          visit(child);
        }
        return;
      }
      if (!contract && rel !== catalog && !selected(rel)) {
        if (rel.endsWith(".json")) jsonFiles.push(rel);
        return;
      }
      discoveredFiles++;
      if (!stat.isFile() || stat.size > maxBytes) {
        diagnostics.push({
          file: rel,
          message: "扫描输入必须为不超过 2 MiB 的普通文件",
        });
        return;
      }
      const data = fs.readFileSync(file);
      if (data.includes(0)) throw new Error("binary");
      const content = decoder.decode(data);
      contents.set(rel, content);
      loadedBytes += data.length;
    } catch {
      diagnostics.push({
        file: rel,
        message: "读取失败，请核对文件权限及 UTF-8 编码",
      });
    }
  }
  visit(".");
  const roots = contractRoots(contents, diagnostics);
  for (const file of jsonFiles)
    if (roots.some((r) => file.startsWith(r + "/"))) visit(file, true);
  const policies = mapperPolicies(contents, roots, diagnostics);
  const javaFiles = [...contents].filter(([file]) => file.endsWith(".java"));
  if (
    !javaFiles.some(([, text]) =>
      /\b(?:class|interface|enum|record|module)\s+[\p{L}_$]/u.test(
        maskJava(text),
      ),
    )
  ) {
    diagnostics.push({
      file: ".",
      message: "未找到包含 Java 类型或模块声明的源码，不能判定通过",
    });
  }
  return {
    contents,
    policies,
    scan: {
      discoveredFiles,
      loadedFiles: contents.size,
      loadedBytes,
      javaFiles: javaFiles.length,
      excludedRepairSnapshots,
    },
  };
}

function validate(root) {
  const started = Date.now();
  const targetDir = path.resolve(root);
  const issues = [];
  const diagnostics = [];
  const { contents, scan, policies } = readSources(targetDir, diagnostics);
  const transactions = createTransactionIndex(contents);
  for (const [file, content] of contents) {
    if (file.endsWith(".java"))
      checkJavaFile(content, file, issues, transactions);
    else if (mapper.test(file))
      checkMapper(content, file, issues, diagnostics, policies.get(file));
  }
  const endpoints = checkProject(contents, issues);
  checkManagedVersions(contents, issues, diagnostics);
  checkExtensionBeans(contents, issues);
  checkDatabaseReferences(contents, issues, diagnostics);

  for (const diagnostic of diagnostics) {
    const {
      rule = "JAVA_INPUT",
      file,
      line = 1,
      col = 1,
      message,
    } = diagnostic;
    issues.push(
      issue(rule, file, line, col, message, {
        reason: diagnostic.reason || "incomplete-input",
      }),
    );
  }
  issues.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.rule.localeCompare(b.rule),
  );
  const stats = {
    error: 0,
    warn: 0,
    info: 0,
    total: issues.length,
    suppressed: 0,
    byRule: {},
  };
  for (const item of issues) {
    stats[item.severity]++;
    stats.byRule[item.rule] = (stats.byRule[item.rule] || 0) + 1;
  }
  const scanComplete = diagnostics.length === 0;
  const status = scanComplete ? "complete" : "partial";
  const evaluatedRules = Object.keys(rules);
  const partialRules = diagnostics.map(
    ({ rule = "JAVA_INPUT", file, message }) => ({
      rule,
      file,
      reason: message,
    }),
  );
  const coverage = {
    status,
    mode: "full",
    scanComplete,
    scanDiagnostics: diagnostics.length,
    evaluatedRules,
    skippedRules: [],
    partialRules,
  };
  const execution = {
    policy,
    requestedRules: evaluatedRules,
    executedRules: evaluatedRules,
    skippedRules: [],
    checkedFiles: [...contents.keys()].sort(),
    scan,
    transactionAnalysis: transactions.stats,
  };
  return {
    schemaVersion: 1,
    toolVersion: version,
    targetDir,
    ok: scanComplete && stats.error === 0,
    status,
    coverage,
    execution,
    endpoints,
    evaluatedRules,
    skippedRules: [],
    issues,
    suppressed: [],
    stats,
    durationMs: Date.now() - started,
  };
}

module.exports = { validate };
