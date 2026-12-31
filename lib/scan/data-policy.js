"use strict";

// Consume the small, declared data-policy projection only. No generator,
// network service or workspace plugin is required for a full Java scan.
const catalog = ".wl-skills-bd/catalog.config.json";
const defaults = ["contracts", "docs/contracts"];
const safeRelative = (s) =>
  typeof s === "string" &&
  s.length > 0 &&
  !/[\\:\0]/.test(s) &&
  s.split("/").every((part) => part && part !== "." && part !== "..");

function contractRoots(contents, diagnostics) {
  if (!contents.has(catalog)) return defaults;
  try {
    const { modules } = JSON.parse(contents.get(catalog));
    if (
      !modules ||
      typeof modules !== "object" ||
      Array.isArray(modules) ||
      !Object.keys(modules).length
    )
      throw Error();
    const roots = new Set();
    for (const module of Object.values(modules)) {
      if (!Array.isArray(module.contractRoots) || !module.contractRoots.length)
        throw Error();
      for (const rel of module.contractRoots) {
        if (!safeRelative(rel)) throw Error();
        roots.add(rel);
      }
    }
    return [...roots];
  } catch {
    diagnostics.push({
      file: catalog,
      message: "无法确认模块的 contractRoots，请修正项目内的相对契约目录。",
    });
    return [];
  }
}

function mapperPolicies(contents, roots, diagnostics) {
  const policies = new Map();
  for (const [file, value] of contents) {
    if (
      !file.endsWith(".json") ||
      file === catalog ||
      !roots.some((r) => file.startsWith(r + "/"))
    )
      continue;
    let input;
    try {
      input = JSON.parse(value);
    } catch {
      diagnostics.push({
        file,
        message: "契约目录中的 JSON 无法解析，无法核对数据策略。",
      });
      continue;
    }
    if (
      !input ||
      (input.contractKind !== "crud" &&
        !(input.entity && Object.hasOwn(input, "dataPolicy")))
    )
      continue;
    const { module, entity, dataPolicy: rule } = input;
    const dir = input.output?.serviceResources ?? "src/main/resources";
    if (
      input.schemaVersion !== 1 ||
      !safeRelative(dir) ||
      typeof module !== "string" ||
      !/^[a-z][a-zA-Z0-9]*$/.test(module) ||
      typeof entity?.name !== "string" ||
      !/^[A-Za-z_]\w*$/.test(entity.name) ||
      typeof entity.table !== "string" ||
      !/^[A-Za-z_]\w*$/.test(entity.table) ||
      !["company", "none"].includes(rule?.tenant) ||
      !["soft", "physical"].includes(rule?.deletion)
    ) {
      diagnostics.push({
        file,
        message:
          "请核对实体契约、输出目录和 dataPolicy 的隔离与删除选择，不能据此判定通过。",
      });
      continue;
    }
    const target = dir + "/mapper/" + module + "/" + entity.name + "Mapper.xml";
    const policy = {
      tenant: rule.tenant,
      deletion: rule.deletion,
      table: entity.table.toLowerCase(),
      file,
    };
    const previous = policies.get(target);
    if (
      previous &&
      ["tenant", "deletion", "table"].some((k) => previous[k] !== policy[k])
    ) {
      diagnostics.push({
        file,
        message: target + " 的数据策略与 " + previous.file + " 冲突。",
      });
      continue;
    }
    policies.set(target, policy);
  }
  return policies;
}

// Evaluate constraints on mapped CRUD SQL. Never use a policy to suppress
// unbounded-write checks. Conditional fragments cannot prove mandatory scope.
function policyRisks(statements, policy) {
  const risks = [];
  for (const s of statements) {
    if (!["select", "update", "delete"].includes(s.tag)) continue;
    if (!policy) {
      if (
        ["physicalDeleteAtomic", "softDeleteAtomic"].includes(s.id) &&
        s.scopeTokens.some((t) => t.identifier === "revision")
      )
        risks.push({
          line: s.line,
          rule: "JAVA_INPUT",
          message:
            "未找到此原子删除语句的实体契约。核对 contractRoots、输出目录和删除策略。",
        });
      continue;
    }
    const parts = s.scopeTokens;
    const from = parts.findIndex(
      (t) => t.key === (s.tag === "update" ? "update" : "from"),
    );
    if (from < 0 || parts[from + 1]?.identifier !== policy.table) {
      risks.push({
        line: s.line,
        rule: "JAVA_INPUT",
        message: "契约表与 Mapper 语句的主表不匹配，须核对实际作用范围。",
      });
      continue;
    }
    const where = parts.findIndex((t) => t.key === "where");
    const conditions = where < 0 ? [] : parts.slice(where + 1);
    const code = (values) =>
      values
        .map((t) => t.key ?? (t.literal || t.quoted ? "?" : t.text))
        .join(" ");
    const effective = code(conditions).split(
      /\s+(?:order|group|limit|returning|having|for)\b/,
    )[0];
    const has = (re) =>
      !conditions.some((t) => ["or", "union", "select"].includes(t.key)) &&
      re.test(effective);
    const add = (rule, message) =>
      risks.push({
        rule,
        line: s.line,
        message: s.id + "：" + message + "（" + policy.file + "）",
      });
    const company = policy.tenant === "company";
    if (
      company &&
      !has(
        /(?:^|\band )(?:\w+ \. )?company_id = #\{companyId(?:\s*,[^}]*)?\}(?=$| and | \x00| ;)/,
      )
    )
      add(
        s.tag === "select" ? "B7" : "B18",
        "按公司隔离的语句缺少必选 COMPANY_ID 条件，请核对实际 SQL",
      );
    if (
      s.tag !== "select" &&
      (!has(/(?:^|\band )(?:\w+ \. )?id = #\{[^}]+\}(?=$| and | ;)/) ||
        !has(/(?:^|\band )(?:\w+ \. )?revision = #\{[^}]+\}(?=$| and | ;)/))
    )
      add("B18", "受管写入缺少主键或版本条件");
    if (s.tag === "delete") {
      const tenant = company ? " and company_id = #{companyId}" : "";
      const expected =
        "delete from " +
        policy.table +
        " where id = #{entity.id}" +
        tenant +
        " and revision = #{entity.revision}";
      if (policy.deletion !== "physical" || code(parts) !== expected)
        add("B17", "删除不符合实体策略或缺少按主键、隔离范围和版本的原子条件");
    } else if (
      s.tag === "update" &&
      policy.deletion === "soft" &&
      !has(/(?:^|\band )(?:\w+ \. )?delete_flag = 1(?=$| and | ;)/)
    ) {
      add("B18", "软删除实体的更新缺少有效记录条件");
    }
  }
  return risks;
}
module.exports = { catalog, contractRoots, mapperPolicies, policyRisks };
