"use strict";

const path = require("node:path").posix;
const { parseXml } = require("../java-report-xml");
const { annotationsBefore, maskJava } = require("./java-source");
const { issue } = require("./checks");

const child = (node, name) => node?.children.find((item) => item.name === name);
const field = (node, name) => child(node, name)?.text.trim();
function coordinate(node) {
  const group = field(node, "groupId");
  const artifact = field(node, "artifactId");
  if (group && artifact) return group + ":" + artifact;
}

function dependencies(node) {
  return (
    child(node, "dependencies")?.children.filter(
      (item) => item.name === "dependency",
    ) || []
  );
}

// B27 examines only local POM declarations. No Maven lifecycle, parent
// download, plugin execution or assumptions about external BOM versions.
function checkManagedVersions(contents, issues, diagnostics) {
  const poms = new Map();
  const lines = new WeakMap();
  for (const [rel, content] of contents) {
    if (path.basename(rel) !== "pom.xml") continue;
    try {
      const pom = parseXml(content, {
        open: (node, line) => lines.set(node, line),
      });
      if (pom.name !== "project") throw new Error("POM 根元素无效");
      poms.set(rel, pom);
    } catch {
      diagnostics.push({
        rule: "B27",
        file: rel,
        message: "无法解析项目 POM，依赖版本检查未完成",
      });
    }
  }
  for (const [rel, pom] of poms) {
    const managed = new Set();
    const visited = new Set();
    let current = rel;
    while (poms.has(current) && !visited.has(current)) {
      visited.add(current);
      const source = poms.get(current);
      for (const dep of dependencies(child(source, "dependencyManagement"))) {
        if (
          field(dep, "scope") !== "import" &&
          field(dep, "version") &&
          coordinate(dep)
        )
          managed.add(coordinate(dep));
      }
      const parent = child(source, "parent");
      const relativePath = field(parent, "relativePath") ?? "../pom.xml";
      if (!parent || !relativePath) break;
      current = path.join(path.dirname(current), relativePath);
      if (!current.endsWith(".xml")) current = path.join(current, "pom.xml");
      const candidate = poms.get(current);
      if (!candidate) break;
      const group =
        field(candidate, "groupId") ||
        field(child(candidate, "parent"), "groupId");
      const version =
        field(candidate, "version") ||
        field(child(candidate, "parent"), "version");
      if (
        field(parent, "groupId") !== group ||
        field(parent, "artifactId") !== field(candidate, "artifactId") ||
        field(parent, "version") !== version
      )
        break;
    }
    for (const dep of dependencies(pom)) {
      const key = coordinate(dep);
      if (!managed.has(key) || !field(dep, "version")) continue;
      issues.push(
        issue(
          "B27",
          rel,
          lines.get(child(dep, "version")),
          1,
          key + " 已由项目 dependencyManagement 管理，请核对并移除重复版本。",
        ),
      );
    }
  }
}

// B28 requires evidence of two actual components in the scanned sources.
// A single custom handler cannot prove a duplicate in a third-party library.
function checkExtensionBeans(contents, issues) {
  const handlers = [];
  for (const [file, content] of contents) {
    if (!file.endsWith(".java") || /(?:^|\/)src\/test\//.test(file)) continue;
    const code = maskJava(content);
    for (const match of code.matchAll(
      /\bclass\s+(\w+)[^{};]*\bimplements\s+[^{};]*\bMetaObjectHandler\b/g,
    )) {
      const annotations = annotationsBefore(code, match.index);
      if (
        !/@(?:[\w.]+\.)?(?:Component|Service|Configuration|Repository)\b/.test(
          annotations,
        ) ||
        /\babstract\b/.test(annotations)
      )
        continue;
      handlers.push({
        file,
        name: match[1],
        line: code.slice(0, match.index).split("\n").length,
        primary: /@(?:[\w.]+\.)?Primary\b/.test(annotations),
      });
    }
  }
  if (
    handlers.length < 2 ||
    handlers.filter((item) => item.primary).length === 1
  )
    return;
  for (const item of handlers) {
    issues.push(
      issue(
        "B28",
        item.file,
        item.line,
        1,
        "发现多个 MetaObjectHandler 组件，" +
          item.name +
          " 所在上下文未证明存在唯一首选 Bean，请核实条件注册与注入。",
      ),
    );
  }
}

// B31 is conditional on the project's own machine-readable database design.
// No connection to a database, DTO generator or external document service.
function checkDatabaseReferences(contents, issues, diagnostics) {
  const tables = new Set();
  for (const [file, content] of contents) {
    if (!/(?:^|\/)docs\/db-spec\/[^/]+\.json$/.test(file)) continue;
    let spec;
    try {
      spec = JSON.parse(content);
    } catch {
      /* report without disclosing file contents */
    }
    if (!Array.isArray(spec?.tables) || !spec.tables.length) {
      diagnostics.push({
        rule: "B31",
        file,
        message: "数据库表定义应为 JSON，且 tables 数组不能为空",
      });
      continue;
    }
    for (const table of spec.tables) {
      const name = String(table?.name || table?.table || "")
        .trim()
        .toLowerCase();
      const fields = table?.fields || table?.columns;
      if (!name || !Array.isArray(fields) || !fields.length) {
        diagnostics.push({
          rule: "B31",
          file,
          message: "缺少表名或字段列表，无法核对数据库表定义",
        });
        continue;
      }
      if (tables.has(name))
        issues.push(issue("B31", file, 1, 1, "重复定义数据库表 " + name));
      tables.add(name);
      const columns = new Set();
      for (const raw of fields) {
        const column = String(
          typeof raw === "string" ? raw : raw?.name || raw?.column || "",
        )
          .trim()
          .toLowerCase();
        if (!column)
          diagnostics.push({
            rule: "B31",
            file,
            message: name + " 存在未命名字段",
          });
        else if (columns.has(column))
          issues.push(
            issue("B31", file, 1, 1, name + " 重复定义字段 " + column),
          );
        else if (/^is_/.test(column))
          issues.push(
            issue(
              "B31",
              file,
              1,
              1,
              name + "." + column + " 使用 is_ 前缀，核实 JavaBean 映射歧义。",
            ),
          );
        columns.add(column);
      }
    }
  }
  if (!tables.size) return;
  const prefixes = new Set(
    [...tables].map((name) => name.match(/^[a-z0-9]+_/)?.[0]).filter(Boolean),
  );
  for (const [file, source] of contents) {
    if (
      !/\.(?:java|xml|sql)$/.test(file) ||
      /(?:^|\/)db\/migration\//.test(file)
    )
      continue;
    const content = file.endsWith(".java")
      ? maskJava(source, { keepStrings: true })
      : source.replace(/<!--[\s\S]*?-->/g, (match) =>
          match.replace(/[^\n]/g, " "),
        );
    const pattern =
      /(?:@TableName\s*\(\s*(?:value\s*=\s*)?["']|\b(?:FROM|JOIN|UPDATE|INTO|TABLE)\s+["\x60]?)([A-Za-z]\w*)/gi;
    const seen = new Set();
    for (const match of content.matchAll(pattern)) {
      const key = match[1].toLowerCase();
      if (
        seen.has(key) ||
        tables.has(key) ||
        !prefixes.has(key.match(/^[a-z0-9]+_/)?.[0])
      )
        continue;
      seen.add(key);
      issues.push(
        issue(
          "B31",
          file,
          content.slice(0, match.index).split("\n").length,
          1,
          "代码引用未登记的表 " +
            match[1] +
            "，请核对 docs/db-spec 中同前缀的表定义。",
        ),
      );
    }
  }
}

module.exports = {
  checkManagedVersions,
  checkExtensionBeans,
  checkDatabaseReferences,
};
