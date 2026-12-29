#!/usr/bin/env node
"use strict";
const { parseArgs } = require("node:util");
const path = require("node:path");
const pkg = require("../package.json");
const api = require("../lib");
const { printAdvice } = require("../lib/java-advice");
const args = process.argv.slice(2);
const help = `Java Standards ${pkg.version}   Java / Maven 工程规范

  init [--hook] [--scopes base,orders]     预览接入，核对后追加 --confirm --plan-hash <值>
  update [--hook]                         核对受管配置，补齐缺项，不覆盖自定义内容
  prepare [--online]                      用隔离样例验证 Maven 插件，默认离线
  hooks enable [--confirm]                预览或启用本仓库提交钩子
  doctor [--hook]                         核对本地安装、POM、规则与活动入口
  check [--staged]                        检查 Java 源码，或只检查将要提交的快照
  advise                                  查看本次暂存的修复建议，不改动代码
  validate                                项目级静态规则扫描，输出可供 CI 解析的报告
  commit validate --file <路径>           核对提交说明，也可用 --message <标题>
  commit check --range <base>..<head>      核对真实提交范围，包括合并记录
  branch [--name <分支>]                  检查个人分支命名

  --target <工程根目录>  --json  --version  --help`;
function dispatch() {
  const bool = [
    "json",
    "version",
    "help",
    "hook",
    "online",
    "confirm",
    "staged",
  ];
  const strings = [
    "target",
    "plan-hash",
    "scopes",
    "range",
    "name",
    "file",
    "message",
  ];
  const options = Object.fromEntries(
    [...bool, ...strings].map((k) => [
      k,
      { type: bool.includes(k) ? "boolean" : "string" },
    ]),
  );
  const { positionals, values: o } = parseArgs({
    args,
    options,
    allowPositionals: true,
  });
  if (o.version) return console.log(pkg.version);
  if (o.help || !args.length) return console.log(help);
  const [cmd, sub, ...rest] = positionals;
  const allowed = {
    init: ["hook", "scopes", "confirm", "plan-hash"],
    update: ["hook", "scopes", "confirm", "plan-hash"],
    check: ["staged"],
    advise: [],
    validate: [],
    doctor: ["hook"],
    prepare: ["online"],
    commit: sub === "validate" ? ["file", "message"] : ["range"],
    branch: ["name"],
    hooks: ["confirm"],
  };
  if (
    !Object.hasOwn(allowed, cmd) ||
    rest.length ||
    (cmd === "hooks"
      ? sub !== "enable"
      : cmd === "commit"
        ? !["check", "validate"].includes(sub)
        : sub !== undefined && !(cmd === "validate" && sub === "."))
  )
    throw Error("无法识别命令，请用 java-standards --help 查看用法。");
  for (const key of Object.keys(o))
    if (!["target", "json", ...allowed[cmd]].includes(key))
      throw Error("当前命令不支持 --" + key);
  const root = path.resolve(o.target || ".");
  if (cmd === "init" || cmd === "update") {
    const scopes = o.scopes?.split(",").map((v) => v.trim());
    const plan = api.buildJavaSetupPlan(root, { hook: o.hook, scopes });
    if (!plan.ok) return plan;
    if (
      o.confirm !== Boolean(o["plan-hash"]) &&
      (o.confirm || o["plan-hash"] !== undefined)
    )
      throw Error("写入需同时提供 --confirm 和预览中的 --plan-hash。");
    return o.confirm
      ? api.applyJavaSetupPlan(plan, {
          confirm: true,
          planHash: o["plan-hash"],
        })
      : api.publicJavaSetupPlan(plan);
  }
  if (cmd === "prepare")
    return api.checkJava(root, { prepare: true, online: o.online });
  if (cmd === "doctor") return api.javaDoctor(root, { hook: o.hook });
  if (cmd === "hooks")
    return require("../lib/activate").activate(root, o.confirm);
  if (cmd === "check") return api.checkJava(root, { staged: o.staged });
  if (cmd === "advise")
    return api.stagedAdvice(api.checkJava(root, { staged: true }));
  if (cmd === "validate") return api.validate(root);
  if (cmd === "branch") return api.git.checkBranch(root, o.name);
  if (sub === "validate") {
    if ((o.file === undefined) === (o.message === undefined))
      throw Error("请提供 --file 或 --message 中的一项。");
    return o.file !== undefined
      ? api.git.validateFile(root, o.file)
      : api.git.validateMessage(root, o.message);
  }
  if (!o.range) throw Error("请提供 --range base..head。");
  return api.git.validateRange(root, o.range);
}
function print(result) {
  if (args.includes("--json"))
    return console.log(JSON.stringify(result, null, 2));
  if (result.kind === "java-repair-advice") return printAdvice(result);
  if (result.kind === "java-check" && result.scope === "staged")
    return printAdvice(api.stagedAdvice(result));
  for (const msg of result.errors || [])
    console.error(
      typeof msg === "string"
        ? msg
        : [msg.path || msg.section, msg.message].filter(Boolean).join("  "),
    );
  if (result.reason) console.log(result.reason);
  for (const warning of result.warnings || []) console.log(warning);
  for (const item of result.actions || []) console.log(item.action, item.rel);
  if (result.hook?.hint) console.log(result.hook.hint);
  if (result.next) console.log(result.next);
  if (result.planHash && !result.state)
    console.log("核对后在原命令追加 --confirm --plan-hash " + result.planHash);
  for (const issue of result.issues || result.findings || [])
    console.log(
      issue.severity,
      issue.file + ":" + issue.line,
      issue.rule,
      issue.message,
    );
  console.log(
    "Java Standards",
    pkg.version,
    result.state || result.status || (result.ok ? "通过" : "未通过"),
    result.files
      ? result.files.length + " 个文件"
      : result.stats
        ? result.stats.total + " 个问题"
        : "",
  );
}
try {
  const result = dispatch();
  if (result) {
    print(result);
    process.exitCode = result.ok
      ? 0
      : result.status === "invalid" ||
          result.status === "partial" ||
          result.reason === "invalid-plan"
        ? 2
        : 1;
  }
} catch (err) {
  console.error(args.includes("--json") ? "" : err.message);
  if (args.includes("--json"))
    console.log(
      JSON.stringify({ ok: false, status: "invalid", errors: [err.message] }),
    );
  process.exitCode = 2;
}
