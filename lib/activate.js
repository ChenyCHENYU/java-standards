"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { buildJavaSetupPlan } = require("./java-setup");
const { javaDoctor } = require("./java-doctor");

// Only opt in a specific checkout. Never replace existing scripts or global Git settings.
function activate(root, confirm) {
  const run = (...args) =>
    execFileSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  if (
    fs.realpathSync(run("rev-parse", "--show-toplevel")) !==
    fs.realpathSync(root)
  )
    throw Error("请在当前项目自己的 Git 根目录启用。");
  const plan = buildJavaSetupPlan(root, { hook: true });
  if (!plan.ok) return plan;
  if (plan.actions.length) throw Error("请先完成 init --hook 并复核计划。");
  const doctor = javaDoctor(root);
  if (!doctor.ok) return doctor;
  if (doctor.hook.active)
    return { ok: true, status: "active", path: doctor.hook.path };
  if (plan.hook.configured !== null)
    throw Error("保留原有 Git 钩子配置，请先核对活动入口。");
  const current = run(
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "hooks",
  );
  const existing = fs.existsSync(current)
    ? fs
        .readdirSync(current)
        .filter((s) => !s.endsWith(".sample") && !s.startsWith("."))
    : [];
  const extra = fs
    .readdirSync(path.join(root, ".githooks"))
    .filter((f) => !["pre-commit", "commit-msg"].includes(f));
  if (existing.length || extra.length)
    throw Error("已有其他 Git 钩子，不能自动切换路径。请人工合并入口。");
  if (!confirm)
    return {
      ok: true,
      status: "preview",
      path: ".githooks",
      next: "核对两个脚本后运行 java-standards hooks enable --confirm",
    };
  run("config", "--local", "core.hooksPath", ".githooks");
  try {
    const after = javaDoctor(root, { hook: true });
    if (!after.ok) throw Error("Git 未启用指定的提交钩子。");
    return { ok: true, status: "active", path: after.hook.path };
  } catch (error) {
    if (run("config", "--local", "--get", "core.hooksPath") === ".githooks")
      run("config", "--local", "--unset", "core.hooksPath", "^\\.githooks$");
    throw error;
  }
}
module.exports = { activate };
