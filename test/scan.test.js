"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { validate } = require("../lib/scan/validate");
const { checkLocal, localRules } = require("../lib/scan/checks");
const {
  parseMapperStatements,
  duplicateMapperColumns,
} = require("../lib/scan/mapper-sql");

const java = "src/main/java/demo/";
const rootFile = java + "App.java";
const mapperFile = "src/main/resources/mapper/ItemMapper.xml";
const { javaMethods } = require("../lib/scan/java-source");

function project(t, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "standards-scan-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const put = (file, content) => {
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  };
  for (const [file, content] of Object.entries(files)) put(file, content);
  return { root, put };
}

const riskSource = `package demo;
import org.springframework.stereotype.Component;
@Component
@ToString
class Cache {
  private String password;
  Cache(int count) {}
  Cache(String key) {}
  void store() {
    redis.opsForValue().set(key, value);
    redis.keys("*");
    records.saveBatch(rows, 1001);
  }
}`;

test("B10 按声明至结束行计数，四种访问形式的 79、80、81 行使用同一阈值", (t) => {
  const { root, put } = project(t);
  for (const modifier of ["public ", "protected ", "private ", ""]) {
    for (const size of [79, 80, 81]) {
      const lines = [
        "package demo;",
        "class App {",
        '  @SuppressWarnings({"unused", "rawtypes"})',
        "  " + modifier + "static <T extends Number>",
        "  int total(",
        "    final T input) throws IllegalArgumentException {",
        "    int amount = input.intValue();",
        '    String text = "} void fake() {";',
        "    /* } void ignored() { */",
        ...Array(size - 8).fill("    amount++;"),
        "    return amount;",
        "  }",
        "}",
      ];
      put(rootFile, lines.join("\r\n"));
      const report = validate(root);
      assert.equal(report.coverage.scanComplete, true);
      const issues = report.issues.filter((x) => x.rule === "B10");
      assert.equal(issues.length, Number(size > 80));
      const staged = [];
      checkLocal(lines.join("\r\n"), rootFile, staged);
      assert.deepEqual(
        staged.filter((i) => i.rule === "B10"),
        issues,
      );
      if (size > 80) {
        assert.equal(issues[0].line, 4);
        assert.match(issues[0].message, /total\(\) 共 81 行/);
      }
    }
  }
});

test("声明识别跳过构造、控制块、匿名对象创建、字段和 Lambda，保留方法注解", () => {
  const source = [
    "class App {",
    "  public App() {}",
    "  App(int value) {}",
    "  Runnable worker = () -> {};",
    "  Object field = new Object() {};",
    '  @Action(name="test", aliases={@Alias("one"), @Alias("two")})',
    "  public void run(@Param(value={1, 2}) int x) {",
    "    if (x > 0) { } else if (x < 0) { }",
    "    for (int i = 0; i < x; i++) { }",
    "    synchronized (this) { }",
    "  }",
    "  Object make() { return new Object() {}; }",
    "  static class Nested { final int item() { return 1; } }",
    "}",
  ].join("\n");
  const { methods } = javaMethods(source);
  assert.deepEqual(
    methods.map((m) => [m.name, m.visibility, m.line]),
    [
      ["run", "public", 7],
      ["make", "package-private", 12],
      ["item", "package-private", 13],
    ],
  );
  assert.match(methods[0].annotations, /@Action/);
  assert.match(methods[0].parameters, /@Param/);
});

test("五条文件级规则能逐项检出，并正确处理排除注解、注释和临界批量", () => {
  const issues = [];
  checkLocal(riskSource, "Cache.java", issues);
  assert.deepEqual(localRules, ["B10", "B13", "B15", "B19", "B25", "B34"]);
  assert.deepEqual(
    issues.map((item) => item.rule),
    localRules.filter((r) => r !== "B10"),
  );
  assert.equal(issues.find((item) => item.rule === "B19").severity, "warn");
  const clean = riskSource
    .replace(
      "private String password",
      "@ToString.Exclude private String password",
    )
    .replace("Cache(int count)", "Cache()")
    .replace("set(key, value)", "set(key, value, ttl)")
    .replace("redis.keys", "// redis.keys")
    .replace("1001", "1000");
  const second = [];
  checkLocal(clean, "Cache.java", second);
  assert.deepEqual(second, []);
});

test("全量扫描返回真实文件清单和规则结果，重复扫描不会复用旧内容", (t) => {
  const { root, put } = project(t, {
    [rootFile]: "package demo; class App {}",
    ["target/" + rootFile]: riskSource,
    ".github/java-quality/archunit/LayerRulesTest.java": riskSource,
  });
  const clean = validate(root);
  assert.equal(clean.ok, true);
  assert.equal(clean.schemaVersion, 1);
  assert.equal(clean.coverage.mode, "full");
  assert.equal(clean.coverage.status, "complete");
  assert.equal(clean.coverage.scanComplete, true);
  assert.deepEqual(clean.execution.checkedFiles, [rootFile]);
  assert.deepEqual(
    clean.execution.executedRules,
    Array.from({ length: 34 }, (_, i) => "B" + (i + 1)),
  );
  put(rootFile, riskSource);
  const failure = validate(root);
  assert.equal(failure.ok, false);
  assert.equal(failure.coverage.scanComplete, true);
  assert.ok(
    failure.issues.some(
      (item) =>
        item.rule === "B13" && item.file === rootFile && item.line === 10,
    ),
  );
  assert.equal(fs.readFileSync(path.join(root, rootFile), "utf8"), riskSource);
});

test("修复快照保留在磁盘但不再重复参与扫描，当前工程问题仍须阻断", (t) => {
  const dir =
    "quality-reports/repair/snapshots/FP-1f458902-3f0e-4354-8834-bd17a3e8e0aa";
  const file = java + "HealthController.java";
  const broken =
    '@EnableGlobalMethodSecurity(prePostEnabled = true) class HealthController { @Operation @GetMapping("/health") public void read() {} }';
  const fixed = broken.replace(
    "@GetMapping",
    '@PreAuthorize("reader") @GetMapping',
  );
  const { root, put } = project(t, { [file]: broken });
  assert.equal(validate(root).stats.byRule.B1, 1);
  put(dir + "/" + file, broken);
  put(dir + "/pom.xml", "invalid");
  put(file, fixed);
  const report = validate(root);
  assert.equal(report.ok, true);
  assert.deepEqual(report.execution.checkedFiles, [file]);
  assert.deepEqual(report.execution.scan.excludedRepairSnapshots, [dir]);
  assert.equal(fs.readFileSync(path.join(root, dir, file), "utf8"), broken);
  put(file, broken);
  assert.equal(validate(root).stats.byRule.B1, 1);
  for (const name of [
    "feature/" + dir,
    dir + "-other",
    "quality-reports/repair/snapshots/FP-abc",
  ]) {
    put(name + "/" + file, broken);
    assert.ok(
      validate(root).issues.some(
        (x) => x.file === name + "/" + file && x.rule === "B1",
      ),
    );
  }
});

test("只有历史快照时不能算业务源码扫描通过", (t) => {
  const dir =
    "quality-reports/repair/snapshots/FP-1f458902-3f0e-4354-8834-bd17a3e8e0aa";
  const { root } = project(t, { [dir + "/" + rootFile]: "class App {}" });
  const report = validate(root);
  assert.equal(report.ok, false);
  assert.equal(report.coverage.scanComplete, false);
  assert.equal(report.execution.scan.javaFiles, 0);
});

test("完整项目中的 34 条规则都有可触发的违规样例", (t) => {
  const { root, put } = project(t);
  for (let i = 0; i < 21; i++)
    put(java + "Type" + i + ".java", "class Type" + i + " {}");
  put(java + "Cache.java", riskSource);
  put(
    java + "AppController.java",
    `@Api
class AppController {
  @GetMapping("/items")
  public void items() {}
  @PreAuthorize("hasRole('reader')")
  @GetMapping("/items")
  public void duplicate() {}
}`,
  );
  put(
    java + "ItemService.java",
    `@RequiredArgsConstructor
class ItemService {
  ${Array.from({ length: 11 }, (_, i) => "private final Helper helper" + i + ";").join("\n  ")}
  public void save() { throw new RuntimeException(); }
  @Transactional
  public void run() {
    rabbitTemplate.convertAndSend(message);
    restTemplate.exchange(url);
    cache.setnx(key, value);
    new JdkSerializationRedisSerializer();
    ${"if (item != null) { count++; }\n".repeat(12)}
    ${"count++;\n".repeat(500)}
  }
}`,
  );
  put(
    mapperFile,
    `<mapper namespace="demo.MissingMapper">
  <select id="page">select * from sample_item where changed_time &gt;= #{cursor} order by changed_time limit 10</select>
  <select id="sort">select tenant_id from sample_item order by \${sort}</select>
  <delete id="clear">delete from sample_item</delete>
</mapper>`,
  );
  put(
    "pom.xml",
    `<project>
  <dependencyManagement><dependencies><dependency>
  <groupId>sample</groupId><artifactId>util</artifactId><version>1</version>
  </dependency></dependencies></dependencyManagement>
  <dependencies><dependency><groupId>sample</groupId><artifactId>util</artifactId>
  <version>2</version></dependency></dependencies>
</project>`,
  );
  put(
    java + "First.java",
    "@Component class First implements MetaObjectHandler {}",
  );
  put(
    java + "Second.java",
    "@Service class Second implements MetaObjectHandler {}",
  );
  put(
    java + "ItemPageDTO.java",
    "class ItemPageDTO { private int size = 500; }",
  );
  put(
    "docs/db-spec/items.json",
    JSON.stringify({ tables: [{ name: "sample_other", fields: ["id"] }] }),
  );
  put(
    java + "ItemRequestDTO.java",
    "class ItemRequestDTO { ItemRequestDTO(int id) {} }",
  );
  const report = validate(root);
  assert.equal(
    report.coverage.status,
    "complete",
    JSON.stringify(report.coverage.partialRules),
  );
  assert.equal(report.ok, false);
  for (let i = 1; i <= 34; i++) {
    const hit = report.issues.find((item) => item.rule === "B" + i);
    assert.ok(hit, "未触发规则 B" + i);
    assert.ok(
      hit.file &&
        hit.line >= 1 &&
        hit.message &&
        ["warn", "error"].includes(hit.severity),
    );
  }
});

test("缺少输入、无效编码、超长文件和解析失败均不会成为完整扫描", (t) => {
  const { root, put } = project(t);
  assert.equal(validate(root).coverage.scanComplete, false);
  put(rootFile, "// class Fake {}");
  assert.equal(validate(root).ok, false);
  put(rootFile, "class App {}");
  put(java + "Invalid.java", Buffer.from([0xff, 0xfe]));
  put(java + "Large.java", " ".repeat(2 * 1024 * 1024 + 1));
  put(mapperFile, "<mapper>");
  put("pom.xml", "<project>");
  put("docs/db-spec/spec.json", "{");
  const invalid = validate(root);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.coverage.status, "partial");
  assert.equal(invalid.coverage.scanDiagnostics, 5);
  assert.equal(invalid.coverage.scanComplete, false);
  assert.deepEqual(
    new Set(invalid.issues.map((item) => item.rule)),
    new Set(["JAVA_INPUT", "B26", "B27", "B31"]),
  );
});

test("Mapper XML 可展开本地片段，拒绝无法解析的引用和循环", () => {
  const result = parseMapperStatements(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE mapper PUBLIC "-//mybatis.org//DTD Mapper 3.0//EN" "https://mybatis.org/dtd/mybatis-3-mapper.dtd">
<mapper namespace="demo.Test">
  <sql id="cols">a as value, b as value</sql>
  <select id="read">SELECT <include refid="cols"/> FROM t</select>
</mapper>`);
  assert.equal(result.diagnostic, null);
  assert.equal(duplicateMapperColumns(result.statements)[0].line, 4);
  const cycle = parseMapperStatements(
    '<mapper><sql id="a"><include refid="a"/></sql><select id="q"><include refid="a"/></select></mapper>',
  );
  assert.equal(cycle.diagnostic.reason, "mapper-expansion-incomplete");
  assert.equal(
    parseMapperStatements("<mapper>&unknown;</mapper>").diagnostic.reason,
    "invalid-mapper-xml",
  );
});

test("单租户常规增删改查按业务键约束即可，无需公司、软删除或版本字段", (t) => {
  const { root, put } = project(t, {
    [java + "ItemMapper.java"]:
      "package demo; @Mapper public interface ItemMapper {}",
    [java + "Catalog.java"]: `package demo;
class Catalog {
  public void read() {
    baseMapper.selectById(key);
    baseMapper.deleteById(key);
    lambdaUpdate().eq(Item::getCode, key).set(Item::getName, value).update();
    jdbcTemplate.update("DELETE FROM item WHERE code = ?", key);
  }
}`,
    [mapperFile]: `<mapper namespace="demo.ItemMapper">
  <select id="one">select code, name from item where code = #{key}</select>
  <update id="change">update item set name = #{newName} where code = #{key}</update>
  <delete id="remove">delete from item <where>code = #{key}</where></delete>
</mapper>`,
  });
  assert.deepEqual(validate(root).issues, []);
  put(
    mapperFile,
    `<mapper namespace="demo.ItemMapper">
  <select id="one">select tenant_id, code from item where code = #{key}</select>
</mapper>`,
  );
  const uncertain = validate(root);
  assert.equal(uncertain.ok, true);
  assert.deepEqual(
    uncertain.issues.map((i) => [i.rule, i.severity]),
    [["B7", "warn"]],
  );
  put(
    mapperFile,
    `<mapper namespace="demo.ItemMapper">
  <select id="one">select tenant_id, code from item where tenant_id = #{tenantId}</select>
  <update id="change">update item set name = #{value}<where><if test="code != null">code = #{code}</if></where></update>
  <delete id="clear">delete from item where 1 = 1</delete>
</mapper>`,
  );
  const unsafe = validate(root);
  assert.equal(unsafe.ok, false);
  assert.deepEqual(
    unsafe.issues.map((i) => i.rule),
    ["B18", "B17", "B18"],
  );
});

test("局部 POM 继承、唯一首选组件与登记表名的正反例", (t) => {
  const coordinates =
    "<groupId>test</groupId><artifactId>base</artifactId><version>1</version>";
  const dependency =
    "<dependency><groupId>demo</groupId><artifactId>lib</artifactId><version>1</version></dependency>";
  const { root, put } = project(t, {
    "pom.xml":
      "<project>" +
      coordinates +
      "<dependencyManagement><dependencies>" +
      dependency +
      "</dependencies></dependencyManagement></project>",
    "app/pom.xml":
      "<project><parent>" +
      coordinates +
      "</parent><artifactId>app</artifactId><dependencies>" +
      dependency +
      "</dependencies></project>",
    [java + "Entry.java"]: '@TableName("demo_entry") class Entry {}',
    [java + "PrimaryHandler.java"]:
      "@Primary @Component class PrimaryHandler implements MetaObjectHandler {}",
    [java + "Secondary.java"]:
      "@Component class Secondary implements MetaObjectHandler {}",
    "docs/db-spec/catalog.json": JSON.stringify({
      tables: [{ name: "demo_entry", columns: ["id", "name"] }],
    }),
  });
  const locked = validate(root);
  assert.deepEqual(
    locked.issues.map((i) => [i.file, i.rule]),
    [["app/pom.xml", "B27"]],
  );
  put(
    "app/pom.xml",
    "<project><parent>" +
      coordinates +
      "</parent><artifactId>app</artifactId><dependencies>" +
      dependency.replace("<version>1</version>", "") +
      "</dependencies></project>",
  );
  assert.deepEqual(validate(root).issues, []);
  put(java + "Entry.java", '@TableName("demo_removed") class Entry {}');
  assert.deepEqual(
    validate(root).issues.map((i) => i.rule),
    ["B31"],
  );
});

test("方法与映射注解同一行仍检查权限和重复路由，注释及测试配置不能启用生产授权", (t) => {
  const file = java + "CompactController.java";
  const { root, put } = project(t, {
    [file]: `@RestController @RequestMapping("/api") class CompactController {
  /* @PreAuthorize("ignore") */ @GetMapping("/items") public void read() {}
  @PreAuthorize("isAuthenticated()") @GetMapping("/items") public void other() {}
}`,
    [rootFile]: "// @EnableMethodSecurity\nclass App {}",
    "src/test/java/demo/TestApp.java": "@EnableMethodSecurity class TestApp {}",
  });
  const report = validate(root);
  assert.equal(report.endpoints.length, 2);
  assert.equal(report.endpoints[0].path, "/api/items");
  assert.equal(report.stats.byRule.B30, 1);
  assert.equal(report.stats.byRule.B1, 1);
  assert.equal(report.stats.byRule.B24, 1);
  put(rootFile, "@EnableMethodSecurity class App {}");
  assert.equal(validate(root).stats.byRule.B24, undefined);
});
