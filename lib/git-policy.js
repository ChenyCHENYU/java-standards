"use strict";

const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { resolveWithin } = require("./manifest");

const CONFIG = "quality-tools/java-standards.json";
const TYPES = [
  "feat",
  "fix",
  "perf",
  "refactor",
  "docs",
  "test",
  "style",
  "build",
  "ci",
  "chore",
  "revert",
];
const MODULE = /^[a-z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*$/;
const PROTECTED = new Set([
  "dev",
  "sit",
  "uat",
  "pre",
  "prd",
  "prod",
  "main",
  "master",
]);
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MERGE = /^Merge branch '([\w./-]+)' into '([\w./-]+)'$/;

function result(errors, data = {}) {
  return { ok: errors.length === 0, errors, ...data };
}

function parseConfig(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return result([`${CONFIG} 需要有效的 JSON。`]);
  }
  const errors = [];
  if (value?.schemaVersion !== 1) errors.push("schemaVersion 必须为 1。");
  const scopes = value?.scopes;
  if (!Array.isArray(scopes) || !scopes.length) {
    errors.push("请在 scopes 数组登记至少一个模块。");
  } else {
    if (scopes.some((s) => typeof s !== "string" || !MODULE.test(s))) {
      errors.push(
        "scopes 的模块名须以小写英文字母开头，使用英文字母、数字或单个短横线连接。",
      );
    }
    if (new Set(scopes).size !== scopes.length)
      errors.push("scopes 中有重复模块。");
  }
  if (
    value?.branchCheck !== undefined &&
    typeof value.branchCheck !== "boolean"
  ) {
    errors.push("branchCheck 只能为 true 或 false。");
  }
  if (
    value?.requireDetailSeparator !== undefined &&
    typeof value.requireDetailSeparator !== "boolean"
  ) {
    errors.push("requireDetailSeparator 只能为 true 或 false。");
  }
  if (errors.length) return result(errors);
  return result([], {
    config: {
      schemaVersion: 1,
      scopes,
      branchCheck: value.branchCheck ?? false,
      requireDetailSeparator: value.requireDetailSeparator ?? false,
    },
  });
}

function loadPolicy(root) {
  try {
    const file = resolveWithin(root, CONFIG);
    if (!fs.statSync(file).isFile())
      return result([CONFIG + " 必须是普通文件。"]);
    return parseConfig(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return result([
      `无法读取 ${CONFIG} (${error.code || "路径异常"})，请核对项目目录和配置文件。`,
    ]);
  }
}

function git(root, ...args) {
  return childProcess.execFileSync("git", ["--no-replace-objects", ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
    maxBuffer: 16 * 1024 * 1024,
  });
}

function currentBranch(root) {
  return git(root, "symbolic-ref", "--quiet", "HEAD")
    .trim()
    .replace(/^refs\/heads\//, "");
}

function personalBranch(config, branch) {
  const errors = [];
  const match = /^dev-[0-9]+-(.+)$/.exec(branch);
  if (PROTECTED.has(branch))
    errors.push(`受保护分支 ${branch} 禁止直接提交，请通过合并请求合入。`);
  else if (!match) errors.push("个人分支格式为 dev-工号-模块，工号使用数字。");
  else if (!config.scopes.includes(match[1]))
    errors.push(`分支模块 ${match[1]} 未在 scopes 登记。`);
  return result(errors, { branch });
}

function checkBranch(root, name) {
  const policy = loadPolicy(root);
  if (!policy.ok) return policy;
  try {
    return personalBranch(policy.config, name ?? currentBranch(root));
  } catch {
    return result([
      "无法读取当前分支，请确认位于 Git 工作区且 HEAD 指向分支。",
    ]);
  }
}

function inspect(config, message, parents = []) {
  const header = String(message ?? "").split(/\r?\n/, 1)[0];
  const errors = [];
  const merge = MERGE.exec(header);
  if (merge || parents.length > 1) {
    if (parents.length !== 2 || parents[0] === parents[1])
      errors.push("合并标题需要两个不同的父提交。");
    if (!merge)
      return result(
        [...errors, "合并标题须为 Merge branch '<源分支>' into '<目标分支>'。"],
        { header },
      );
    const [, source, target] = merge;
    if (source === target) errors.push("合并的源分支与目标分支不能相同。");
    if (target === "dev") errors.push(...personalBranch(config, source).errors);
    if (target === "sit" && source !== "dev") errors.push("sit 只能合入 dev。");
    return result(errors, { header, source, target, parents });
  }
  const match = /^([a-z][a-z0-9-]*)\(([a-z][a-zA-Z0-9-]*)\): (\S.*)$/u.exec(
    header,
  );
  const length = [...header].length;
  if (length > 100)
    errors.push(`提交标题整行最多 100 个字符，当前 ${length} 个。`);
  if (!match || /[\u0000-\u001f\u007f]|\s$/u.test(header)) {
    errors.push(
      "请使用 type(scope): message，括号和冒号用半角，冒号后留一个空格，行末不留空白。",
    );
  } else {
    const [, type, scope, subject] = match;
    if (!TYPES.includes(type))
      errors.push(`未知 type ${type}，可选 ${TYPES.join(", ")}。`);
    if (!config.scopes.includes(scope))
      errors.push(`scope ${scope} 未登记，请核对 ${CONFIG} 中的 scopes。`);
    if (!/\p{Script=Han}/u.test(subject) || subject === "修改")
      errors.push("请用中文写明改动的功能和内容。");
    if (
      config.requireDetailSeparator &&
      !/^[^-\s](?:[^-]*[^-\s])?-[^\s-].*$/u.test(subject)
    )
      errors.push(
        "本项目要求用“功能点-具体修改”说明改动，短横线前后不留空格。",
      );
  }
  return result(errors, { header });
}

function validateMessage(root, message) {
  const policy = loadPolicy(root);
  return policy.ok ? inspect(policy.config, message) : policy;
}

function resolveCommit(root, ref) {
  const oid = git(
    root,
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${ref}^{commit}`,
  ).trim();
  if (!OID.test(oid)) throw new Error("Invalid commit");
  return oid;
}

// A linked worktree stores MERGE_HEAD outside its working directory.
function pendingMerge(root) {
  if (!fs.existsSync(path.resolve(root, ".git")) && !process.env.GIT_DIR)
    return [];
  const file = path.resolve(
    root,
    git(root, "rev-parse", "--git-path", "MERGE_HEAD").trimEnd(),
  );
  if (!fs.existsSync(file)) return [];
  const heads = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
  if (heads.length !== 1 || !OID.test(heads[0]))
    throw new Error("Invalid MERGE_HEAD");
  return [resolveCommit(root, "HEAD"), resolveCommit(root, heads[0])];
}

function verifyPendingRefs(root, checked) {
  const { source, target, parents } = checked;
  if (currentBranch(root) !== target)
    return result(["合并标题的目标与当前分支不一致。"]);
  const published = "refs/remotes/origin/" + source;
  const local = "refs/heads/" + source;
  const upstream = "refs/remotes/origin/" + target;
  const lines = git(
    root,
    "for-each-ref",
    "--format=%(refname)%00%(objectname)",
    published,
    local,
    upstream,
  );
  const refs = new Map(
    lines
      .trimEnd()
      .split("\n")
      .map((line) => line.split("\0")),
  );
  if (
    PROTECTED.has(target) &&
    refs.has(upstream) &&
    refs.get(upstream) !== parents[0]
  ) {
    return result([
      "第一父提交与本地记录的 origin/" + target + " 不一致，请核对目标分支。",
    ]);
  }
  if (parents[1] !== (refs.get(published) ?? refs.get(local))) {
    return result(["合并的第二父提交与标题所指源分支不一致。"]);
  }
  return checked;
}

function validateFile(root, file) {
  const policy = loadPolicy(root);
  if (!policy.ok) return policy;
  let message;
  try {
    const location = path.resolve(root, file);
    if (!fs.statSync(location).isFile())
      return result(["提交消息须来自普通文件。"]);
    message = fs.readFileSync(location, "utf8");
  } catch {
    return result(["无法读取提交消息文件，请检查 --file 路径。"]);
  }
  try {
    const parents = pendingMerge(root);
    const checked = inspect(policy.config, message, parents);
    if (!checked.ok) return checked;
    if (!parents.length) {
      if (!policy.config.branchCheck) return checked;
      return {
        ...checked,
        ...personalBranch(policy.config, currentBranch(root)),
      };
    }
    return verifyPendingRefs(root, checked);
  } catch {
    return result([
      "无法核实当前分支或合并状态，请核对 HEAD、MERGE_HEAD 和源分支。",
    ]);
  }
}

function inspectHistory(config, output) {
  if (!output) return [];
  // %s folds consecutive lines. Read %B so hooks and CI inspect the exact same first line.
  const fields = output.split("\0");
  if (fields.pop() !== "" || fields.length % 3)
    throw new Error("Incomplete git log");
  const commits = [];
  for (let i = 0; i < fields.length; i += 3) {
    const sha = fields[i];
    const parents = fields[i + 1] ? fields[i + 1].split(" ") : [];
    if (!OID.test(sha) || !parents.every((oid) => OID.test(oid)))
      throw new Error("Invalid git log");
    commits.push({ sha, parents, ...inspect(config, fields[i + 2], parents) });
  }
  return commits;
}

function inspectMainline(branch, base, head, commits) {
  if (base === head) return ["受保护分支的核验范围为空，无法核对合并记录。"];
  const index = new Map(commits.map((c) => [c.sha, c]));
  for (let id = head; id !== base;) {
    const commit = index.get(id);
    if (!commit) return ["范围起点必须在受保护分支的第一父链上。"];
    if (!commit.ok || commit.parents.length !== 2 || commit.target !== branch) {
      return [
        `${id.slice(0, 12)} 在 ${branch} 第一父链上，必须为合入该分支的双父合并。`,
      ];
    }
    id = commit.parents[0];
  }
  return [];
}

function validateRange(root, range) {
  const policy = loadPolicy(root);
  if (!policy.ok) return policy;
  const refs = typeof range === "string" ? range.split("..") : [];
  if (
    refs.length !== 2 ||
    refs.some((r) => !/^[\w][\w./-]*(?:[~^][0-9]*)*$/.test(r))
  ) {
    return result(["请指定明确的 Git 范围，例如 origin/dev..HEAD。"]);
  }
  try {
    // Resolve the named target in its branch namespace; an identically named
    // tag must not replace an approved protected branch.
    let target = refs[1];
    let branch;
    if (policy.config.branchCheck) {
      branch =
        target === "HEAD"
          ? currentBranch(root)
          : target.replace(
              /^(?:refs\/heads\/|(?:refs\/remotes\/)?origin\/)/,
              "",
            );
      if (PROTECTED.has(branch) || personalBranch(policy.config, branch).ok) {
        target = /^(?:refs\/remotes\/)?origin\//.test(target)
          ? "refs/remotes/origin/" + branch
          : "refs/heads/" + branch;
      }
    }
    const base = resolveCommit(root, refs[0]);
    const head = resolveCommit(root, target);
    const output = git(
      root,
      "log",
      "--no-show-signature",
      "--format=%H%x00%P%x00%B",
      "-z",
      `${base}..${head}`,
      "--",
    );
    const commits = inspectHistory(policy.config, output);
    const invalid = commits.filter((c) => !c.ok);
    const errors = invalid.flatMap((c) =>
      c.errors.map((e) => `${c.sha.slice(0, 12)} ${e}`),
    );
    const mainline = { status: "disabled", base, head };
    const warnings = [];
    if (policy.config.branchCheck) {
      if (PROTECTED.has(branch)) {
        const issues = inspectMainline(branch, base, head, commits);
        errors.push(...issues);
        mainline.branch = branch;
        mainline.status = issues.length ? "failed" : "passed";
      } else if (personalBranch(policy.config, branch).ok) {
        mainline.status = "not-applicable";
        mainline.branch = branch;
      } else {
        mainline.status = "invalid-target";
        errors.push(
          "分支检查要求范围终点为已登记的个人分支或受保护分支引用，如 origin/dev。仅提供提交号无法核对目标分支的第一父链。",
        );
      }
    } else {
      warnings.push("branchCheck 未启用，本次未核对受保护分支第一父链。");
    }
    return result(errors, {
      range,
      checked: commits.length,
      invalid,
      commits,
      mainline,
      warnings,
    });
  } catch {
    return result([
      "无法读取 Git 提交范围，请核对两端引用、当前分支和本地历史。分离 HEAD 请指定目标分支引用。",
    ]);
  }
}

module.exports = {
  parseConfig,
  loadPolicy,
  validateMessage,
  validateFile,
  validateRange,
  checkBranch,
};
