"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  checkBranch,
  loadPolicy,
  parseConfig,
  validateFile,
  validateMessage,
  validateRange,
} = require("../lib/git-policy");

const config = {
  schemaVersion: 1,
  scopes: ["base", "labReport", "order-item"],
};
const ordinary = "feat(base): 增加服务状态查询";
const merge = "Merge branch 'dev-123-base' into 'dev'";
const base = "a".repeat(40);
const source = "b".repeat(40);
const head = "c".repeat(40);
const middle = "d".repeat(40);

function project(
  t,
  branchCheck = false,
  branch = "main",
  scopes = config.scopes,
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "java-standards-git-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Minimal unborn repository for read-only Git queries. No commits or branch changes.
  for (const name of ["quality-tools", ".git/objects", ".git/refs/heads"]) {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
  }
  fs.writeFileSync(
    path.join(dir, ".git/HEAD"),
    "ref: refs/heads/" + branch + "\n",
  );
  fs.writeFileSync(
    path.join(dir, "quality-tools/java-standards.json"),
    JSON.stringify({ ...config, scopes, branchCheck }),
  );
  fs.writeFileSync(path.join(dir, "message.txt"), ordinary + "\n");
  return dir;
}

function invalid(value, reason) {
  assert.equal(value.ok, false);
  assert.ok(
    value.errors.length &&
      value.errors.every((item) => typeof item === "string"),
  );
  if (reason) assert.match(value.errors.join(" "), reason);
}

test("配置接受模块登记并默认关闭分支检查，非法配置返回错误", (t) => {
  assert.deepEqual(parseConfig(JSON.stringify(config)), {
    ok: true,
    errors: [],
    config: { ...config, branchCheck: false, requireDetailSeparator: false },
  });
  for (const value of [
    "{",
    "null",
    "[]",
    '{"schemaVersion":1}',
    '{"scopes":["base"]}',
    ...[
      [],
      ["base", "base"],
      ["Bad"],
      ["bad--id"],
      ["abc/def"],
      [null],
      "base",
    ].map((scopes) => JSON.stringify({ ...config, scopes })),
    JSON.stringify({ ...config, branchCheck: "false" }),
    JSON.stringify({ ...config, requireDetailSeparator: "true" }),
  ])
    invalid(parseConfig(value));
  const root = project(t);
  assert.deepEqual(loadPolicy(root).config.scopes, config.scopes);
  invalid(loadPolicy(path.join(root, "empty")), /java-standards.json/);
});

test("脚手架单模块 base 共用同一份标题、文件和范围校验", (t) => {
  const root = project(t, false, "main", ["base"]);
  assert.ok(validateMessage(root, ordinary).ok);
  assert.ok(validateFile(root, "message.txt").ok);
  invalid(
    validateMessage(root, "fix(other): 新增状态检查"),
    /scope other 未登记/,
  );
  invalid(validateMessage(root, "无效提交"), /type\(scope\): message/);
  const state = { log: record(head, [base], ordinary) };
  replay(t, state);
  assert.ok(validateRange(root, "before..HEAD").ok);
  state.log = record(head, [base], "feat(labReport): 模块尚未登记");
  invalid(validateRange(root, "before..HEAD"), /scope labReport 未登记/);
});

test("普通提交按首行 Unicode 字符计数，99 和 100 通过，101 拦截", (t) => {
  const root = project(t);
  const prefix = "fix(base): ";
  for (const length of [99, 100, 101]) {
    const title = prefix + "🚀" + "改".repeat(length - prefix.length - 1);
    const checked = validateMessage(root, title + "\r\n" + "正文".repeat(120));
    assert.equal(checked.header, title);
    assert.equal(checked.ok, length <= 100);
    if (!checked.ok) invalid(checked, /101/);
  }
  invalid(
    validateMessage(root, prefix + "改".repeat(100 - prefix.length) + " "),
    /101/,
  );
});

test("正确的类型和模块无需短横线，格式、未登记模块或空说明均拦截", (t) => {
  const root = project(t);
  for (const header of [
    ordinary,
    "perf(labReport): 优化报告查询",
    "test(order-item): 库存-补充缺货用例",
  ]) {
    assert.equal(validateMessage(root, header).ok, true);
  }
  for (const header of [
    "",
    "fix: 模块缺失",
    "fix(): 缺少模块",
    "fix(other): 未登记",
    "wip(base): 类型错误",
    "Fix(base): 大写",
    "fix（base）: 全角括号",
    "fix(base)： 全角冒号",
    "fix(base):缺空格",
    "fix(base):  双空格",
    "fix(base): \t制表符",
    "fix(base): ",
    "fix(base):\n正文",
    "fix(base): 修改",
    "fix(base): service-add query",
    "fix(base): 服务状态-修正查询 ",
    "fix(base): 内容\0",
    merge,
    "Merge branch 'dev' into 'sit'",
  ])
    invalid(validateMessage(root, header));
  invalid(validateFile(root, "missing.txt"), /文件/);
});

test("可选两段式检查只对显式启用的工程生效", (t) => {
  const root = project(t);
  fs.writeFileSync(
    path.join(root, "quality-tools/java-standards.json"),
    JSON.stringify({ ...config, requireDetailSeparator: true }),
  );
  for (const subject of ["订单-修复状态更新", "表-补录名称", "API v2-补充校验"])
    assert.ok(validateMessage(root, "fix(base): " + subject).ok);
  for (const subject of [
    "修改查询条件",
    "-修改查询",
    "列表-",
    "表--新增列",
    "表 -修复列",
    "表- 增加列",
  ])
    invalid(validateMessage(root, "fix(base): " + subject), /功能点-具体修改/);
});

test("单独核对分支时始终执行工号和模块登记检查", (t) => {
  const root = project(t);
  for (const branch of [
    "dev-123-base",
    "dev-0987-order-item",
    "dev-9-labReport",
  ]) {
    assert.equal(checkBranch(root, branch).ok, true);
  }
  for (const branch of [
    "dev",
    "sit",
    "uat",
    "pre",
    "prd",
    "prod",
    "main",
    "master",
  ]) {
    invalid(checkBranch(root, branch), /受保护分支/);
  }
  for (const name of [
    "",
    "dev-user-base",
    "feature/dev-123-base",
    "dev-1-other",
    "dev-1-",
  ]) {
    invalid(checkBranch(root, name));
  }
});

test("commit-msg 默认放行新工程的普通提交，启用分支检查后拒绝共享分支直提", (t) => {
  const root = project(t);
  assert.equal(validateFile(root, path.join(root, "message.txt")).ok, true);
  fs.writeFileSync(path.join(root, "message.txt"), merge);
  invalid(validateFile(root, "message.txt"), /父提交/);
  invalid(validateFile(project(t, true, "dev"), "message.txt"), /受保护分支/);
  const personal = project(t, true, "dev-123-base");
  assert.equal(checkBranch(personal).ok, true);
  assert.equal(validateFile(personal, "message.txt").ok, true);
});

// Replay Git's read-only output. The tests never create merge commits or update refs.
function replay(t, state) {
  t.mock.method(childProcess, "execFileSync", (exe, args) => {
    assert.equal(exe, "git");
    assert.equal(args[0], "--no-replace-objects");
    if (args[1] === "symbolic-ref")
      return "refs/heads/" + (state.branch || "dev") + "\n";
    if (args[1] === "for-each-ref") {
      return args
        .slice(3)
        .filter((ref) => state.refs[ref])
        .map((ref) => ref + "\0" + state.refs[ref] + "\n")
        .join("");
    }
    if (args[1] === "rev-parse") {
      if (args[2] === "--git-path") return "admin/MERGE_HEAD\n";
      assert.deepEqual(args.slice(2, 4), ["--verify", "--end-of-options"]);
      const refs = {
        before: base,
        dev: head,
        "origin/dev": head,
        "refs/heads/dev": head,
        "refs/remotes/origin/dev": head,
        HEAD: head,
        [source]: source,
        ...state.refs,
      };
      const value = refs[args[4].replace(/\^\{commit\}$/, "")];
      if (!value) throw new Error("Missing ref");
      return value + "\n";
    }
    assert.equal(args[1], "log");
    assert.deepEqual(args.slice(-2), [base + ".." + head, "--"]);
    return state.log;
  });
}

test("合并中的 commit-msg 核对真实工作树路径、标题、当前分支和源提交", (t) => {
  const root = project(t, true);
  const state = {
    refs: {
      "refs/remotes/origin/dev-123-base": source,
      "refs/remotes/origin/dev": head,
    },
  };
  replay(t, state);
  fs.mkdirSync(path.join(root, "admin"));
  const file = path.join(root, "admin/MERGE_HEAD");
  fs.writeFileSync(file, source + "\n");
  invalid(validateFile(root, "message.txt"), /合并标题/);
  fs.writeFileSync(path.join(root, "message.txt"), merge);
  assert.equal(validateFile(root, "message.txt").ok, true);
  state.branch = "sit";
  invalid(validateFile(root, "message.txt"), /当前分支/);
  state.branch = "dev";
  state.refs["refs/remotes/origin/dev"] = middle;
  invalid(validateFile(root, "message.txt"), /第一父提交/);
  state.refs["refs/remotes/origin/dev"] = head;
  state.refs["refs/remotes/origin/dev-123-base"] = middle;
  invalid(validateFile(root, "message.txt"), /第二父提交/);
  fs.writeFileSync(file, source + "\n" + middle + "\n");
  invalid(validateFile(root, "message.txt"), /MERGE_HEAD/);
});

function record(sha, parents, header) {
  return [sha, parents.join(" "), header + "\n", ""].join("\0");
}

test("范围检查覆盖侧枝普通提交，拒绝伪造合并、重复父、八爪鱼合并、错误路径", (t) => {
  const root = project(t);
  const state = {
    log:
      record(head, [base, source], merge) +
      record(source, [base], ordinary + "\n正文"),
  };
  replay(t, state);
  const report = validateRange(root, "before..HEAD");
  assert.ok(report.ok);
  assert.equal(report.mainline.status, "disabled");
  assert.match(report.warnings[0], /未核对/);
  assert.equal(report.checked, 2);
  assert.deepEqual(report.commits[0].parents, [base, source]);
  for (const [parents, title] of [
    [[], merge],
    [[base], merge],
    [[base, base], merge],
    [[base, source, middle], merge],
    [[base, source], ordinary],
    [[base, source], "Merge branch 'dev-123-base' into 'sit'"],
    [[base, source], "Merge branch 'unknown' into 'dev'"],
    [[base, source], "Merge branch 'dev' into 'dev'"],
  ]) {
    state.log = record(head, parents, title);
    invalid(validateRange(root, "before..HEAD"));
  }
  state.log =
    record(head, [base, source], "Merge branch 'dev' into 'sit'") +
    record(source, [base], "bad");
  const failure = validateRange(root, "before..HEAD");
  invalid(failure, /bbbbbbbbbbbb/);
  assert.equal(failure.invalid.length, 1);
  assert.equal(failure.invalid[0].sha, source);
});

test("启用分支检查后核对受保护分支第一父链，普通侧枝仍按提交标题检查", (t) => {
  const root = project(t, true);
  const state = {
    log: record(head, [base, source], merge) + record(source, [base], ordinary),
  };
  replay(t, state);
  const checked = validateRange(root, "before..origin/dev");
  assert.ok(checked.ok);
  assert.deepEqual(checked.mainline, {
    status: "passed",
    branch: "dev",
    base,
    head,
  });
  state.refs = {
    [base]: base,
    [head]: head,
    "refs/heads/dev-123-base": head,
    "dev~1": head,
    "origin/dev": middle,
  };
  assert.equal(validateRange(root, "before..origin/dev").mainline.head, head);
  const raw = validateRange(root, base + ".." + head);
  invalid(raw, /分支引用/);
  assert.equal(raw.mainline.status, "invalid-target");
  invalid(validateRange(root, "before..dev~1"), /分支引用/);
  assert.equal(
    validateRange(root, "before..dev-123-base").mainline.status,
    "not-applicable",
  );
  state.log =
    record(head, [middle, source], merge) + record(middle, [base], ordinary);
  invalid(validateRange(root, "before..HEAD"), /第一父链/);
  state.log =
    record(head, [source, base], merge) + record(source, [base], ordinary);
  invalid(validateRange(root, "before..dev"), /第一父链/);
  state.log = record(head, [base, source], "Merge branch 'dev' into 'sit'");
  invalid(validateRange(root, "before..dev"), /第一父链/);
});

test("无范围、选项、三点、命令字符和不存在的引用均不通过", (t) => {
  const root = project(t);
  for (const range of [
    undefined,
    "",
    "HEAD",
    "A...B",
    "A..B..C",
    "A..",
    "--all..HEAD",
    "A..B;echo",
    "A..B\n",
  ]) {
    invalid(validateRange(root, range), /Git 范围/);
  }
  invalid(validateRange(root, "origin/dev..HEAD"), /无法读取/);
});
