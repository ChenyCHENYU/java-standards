![Robot Java Standards · Java 与 Maven 工程的提交检查和项目扫描](./docs/assets/banner.png)

<div align="center">
  <p><strong>提交时检查暂存的 Java 代码和提交说明，合并前可扫描整个 Maven 工程。</strong></p>
  <p>发现问题时，终端直接标出文件、行号、规则和修改建议。开发人员可以就地修复并复查。</p>
  <p>
    <a href="https://www.npmjs.com/package/@robot-admin/java-standards"><img src="https://img.shields.io/npm/v/@robot-admin/java-standards?style=flat-square&amp;color=FFAC78&amp;labelColor=202A3B" alt="npm 版本"></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-22%2B-68D4AD?style=flat-square&amp;labelColor=202A3B" alt="Node.js 22 及以上"></a>
    <a href="https://maven.apache.org/"><img src="https://img.shields.io/badge/Maven-3.9-99BAFA?style=flat-square&amp;labelColor=202A3B" alt="Maven 3.9"></a>
    <img src="https://img.shields.io/badge/JDK-8-FFAC78?style=flat-square&amp;labelColor=202A3B" alt="JDK 8">
  </p>
  <p>
    <a href="#快速开始">快速开始</a> ·
    <a href="#首次接入">首次接入</a> ·
    <a href="#提交被拦截后怎么改">拦截与修复</a> ·
    <a href="#检查范围">检查范围</a> ·
    <a href="#流水线复核">流水线复核</a> ·
    <a href="./docs/scan.md">34 条规则</a>
  </p>
</div>

## 快速开始

**Java Standards 可以独立使用。** 项目把工具安装在 `quality-tools/`，业务服务运行时无需 Node.js。可选的 BD 辅助开发和修正代码，Gate 在受控流水线独立复核。只需要本地提交检查时，安装 Java Standards 即可。

| 你的项目 | 从哪里开始 |
| --- | --- |
| 新建 Java 服务 | 运行 `npx --yes @agile-team/jh4j-cloud-cli@latest create`，选择 **Java 后端**，保留默认勾选的 **Java Standards**。 |
| 刚克隆团队项目 | 在仓库根目录查看 `quality-tools/`。有 `setup.cjs` 时运行 `node quality-tools/setup.cjs`，只有工具清单和锁文件时按[成员接入](#成员接入)恢复。 |
| 已有 Maven 工程，尚未配置检查 | 由维护人按[首次接入](#首次接入)预览改动并确认写入。每个仓库只需配置一次。 |

**脚手架选项怎么选？** 只想在提交时检查代码，勾选 **Java Standards** 即可。只选 BD 或项目内 Gate 时，脚手架仍会安装 Java Standards 以共用 Maven 规则，但不会启用提交钩子。三项全部取消时，生成纯 Maven 工程。

> **先确认检查工具使用的 JDK。** 本版 Maven 规则按 JDK 8 验证。运行 `mvn -v` 查看默认版本。如果 Spotless 提示 JDK 不兼容，先将当前终端的 `WL_BUILD_JAVA_HOME` 指向 JDK 8 安装目录，再重试预检。macOS 已安装 JDK 8 时可执行 `export WL_BUILD_JAVA_HOME="$(/usr/libexec/java_home -v 1.8)"`。无需更改系统默认 JDK。

### 接入后先试这三条命令

在工程根目录运行。下面用 macOS、Linux 或 Git Bash 演示，`export` 只对当前终端生效。

```sh
export PATH="$PWD/quality-tools/node_modules/.bin:$PATH"
java-standards doctor --hook
java-standards check
java-standards validate
```

![接入实测。Git 钩子处于 active 状态，配置诊断和源码检查通过，工程扫描完成](./docs/images/doctor.png)

图中 `active` 表示本仓库已启用钩子，`pass` 表示相应检查通过。`complete` 表示扫描完成，还要看问题清单和退出码。未启用 Git 钩子的工程使用 `java-standards doctor`。

## 提交被拦截后怎么改

在示例库存服务中，`OrderCheck.java` 第 5 行的 `if` 缺少大括号。提交前检查报出 `checkstyle/NeedBraces`，并提示复核条件成立和不成立时的执行路径。开发人员补齐大括号，检查差异，重新暂存同一文件后复验通过。

![真实终端演示。第 5 行缺少大括号，显示规则和修复建议，查看修改并重新暂存后复验通过](./docs/images/pre-commit.png)

**文件改好了，为什么还会被拦截？** Git 提交的是暂存区里的版本。先用 `git diff --cached` 核对待提交内容，再将已审阅的改动重新暂存。以下命令可以在正式提交前复查，不会创建提交。

```sh
java-standards advise
git diff
git add -p
git diff --cached
git hook run pre-commit
```

`advise` 重新检查暂存区，按位置和类别合并建议，不改写源码或暂存区。需要批量排版时，先核对未提交改动，再执行 `mvn -Pwl-quality spotless:apply`。该命令会修改工作区，执行后应重新审阅差异。

## 首次接入

在包含根 `pom.xml` 的 Git 仓库中操作。准备 **Node.js 22 及以上、npm、Git、Maven 3.9 和 JDK 8**。推荐 Node.js 24。

### 1. 安装并检查 Maven 工具链

```sh
npm install --prefix quality-tools --save-dev --save-exact @robot-admin/java-standards
export PATH="$PWD/quality-tools/node_modules/.bin:$PATH"
java-standards prepare --online
```

npm 只安装工具。首次运行 `prepare --online` 允许 Maven 下载所需插件，并在临时样例中检查它们能否正确执行。插件缓存齐备后，运行 `java-standards prepare` 即可离线复查。

### 2. 预览工程改动，再确认写入

把 `base,orders` 换成团队约定的模块标识。多模块工程在根目录统一配置。

```sh
java-standards init --hook --scopes base,orders
```

预览列出准备修改的文件，并在末尾给出 `--confirm --plan-hash` 和本次确认值。核对以下内容后，将预览中给出的参数追加到原命令。配置有变化时重新预览。

| 文件 | 维护人需要确认 |
| --- | --- |
| `pom.xml` | 根 POM 与子模块的继承关系、已有 profile 是否冲突 |
| `.github/java-quality/`、`.editorconfig` | 检查入口、规则、IDE 设置是否与项目约定一致 |
| `quality-tools/java-standards.json` | 提交模块清单、个人分支检查和标题格式 |
| `.githooks/pre-commit`、`.githooks/commit-msg` | 仅选用 `--hook` 时生成，检查代码和提交说明 |

```sh
java-standards init --hook --scopes base,orders --confirm --plan-hash "替换为本次预览值"
git diff -- pom.xml
git status --short
```

已有自定义钩子时，预览和确认命令都去掉 `--hook`，保留原有入口及失败退出码。由维护人分别接入 `java-standards check --staged` 和 `java-standards commit validate --file "$1"`，使用项目本地的命令路径。

### 3. 启用钩子并交给团队

仅在选用了 `--hook` 时执行。先查看计划，确认脚本内容，再激活当前仓库的本地 Git 配置。检测到冲突时工具会停止。

```sh
java-standards hooks enable
java-standards hooks enable --confirm
java-standards doctor --hook
java-standards commit validate --message 'feat(orders): 增加订单状态查询'
```

用一个已知违规文件和修正后的同一文件验证钩子。将工程配置、检查入口、`quality-tools/package.json` 和 `quality-tools/package-lock.json` 纳入评审。忽略 `quality-tools/node_modules/` 和 Maven 构建产物。

## 成员接入

手工接入的仓库，成员首次克隆后按锁文件恢复工具。先核对仓库提供的脚本，再启用本机钩子。已有 `quality-tools/setup.cjs` 的脚手架项目直接使用该脚本，不重复执行 `init`。

```sh
npm ci --prefix quality-tools --ignore-scripts
export PATH="$PWD/quality-tools/node_modules/.bin:$PATH"
java-standards prepare
java-standards hooks enable --confirm
java-standards doctor --hook
```

首次缺少 Maven 插件时，改用 `prepare --online`。项目未选择钩子时，跳过激活并使用 `doctor`。PowerShell 可用 `$env:Path = "$PWD\quality-tools\node_modules\.bin;$env:Path"` 在当前终端使用相同命令。

## 检查范围

| 触发点 | 检查内容 | 复查命令 |
| --- | --- | --- |
| 提交 Java 修改 | 只读 Git 暂存快照，运行 Checkstyle、PMD、Spotless 和 5 项文件级规则 | `java-standards check --staged` |
| 提交说明 | 核对类型、登记模块、中文说明及长度 | `java-standards commit validate --message 'fix(orders): 修正查询条件'` |
| 个人分支 | 核对数字工号和已登记的模块。启用 `branchCheck` 后，`commit-msg` 在普通提交时自动检查 | `java-standards branch` |
| 工程自查 | 检查 Maven 模块内的生产及测试 Java 源码 | `java-standards check` |
| 项目扫描 | 跨文件检查 Java、Mapper XML、POM、配置和 SQL 等，输出 B1 至 B34 规则的结果 | `java-standards validate --json` |

**提交说明**采用 `type(scope): message`，首行含前缀、空格和标点，最多 100 个 Unicode 码点。默认接受自然句和两段式。若项目要求两段式，在 `quality-tools/java-standards.json` 设置 `requireDetailSeparator: true`，同步前端和流水线。个人分支格式为 `dev-工号-模块`，默认可手动检查。`--message` 只预检标题。详见[提交与分支](./docs/git.md)。

**提交前**，B10 和项目扫描使用同一套方法识别与计数，80 行通过，81 行拦截。修改工作区后需重新暂存。

**项目扫描**核对控制器路由、实体契约与 Mapper 等跨文件关系。普通工程无需安装 BD、AI 工具或 Gate。使用实体契约时，在 `docs/contracts`、`contracts` 或已登记的 `contractRoots` 中维护 `dataPolicy`，再执行 `java-standards validate --json`。运行期授权、动态 SQL 和实际事务结果还需业务测试。数据隔离和删除策略按业务边界确定。详见[规则目录与适用条件](./docs/scan.md)。

## 流水线复核

在受控作业中恢复已批准的工具版本，核实待验提交，再独立执行 `doctor`、`check` 和 `validate --json`。保留退出码及原始报告，核对 `ok`、`coverage.scanComplete`、`execution.checkedFiles` 和问题清单。项目使用 Gate 时，由 Gate 核对检查范围、执行结果和批准依据。构建、单元测试及业务验收分别执行。

| 退出码 | 处理方式 |
| --- | --- |
| `0` | 当前命令成功。暂存检查返回 `skipped` 时，本次没有可检查的 Java 变更。 |
| `1` | 按阻断问题、提交说明错误或接入提示修正后重新检查。 |
| `2` | 核实参数、运行环境、输入与扫描范围，恢复检查条件后重跑。 |

<details>
<summary>受保护分支合入后，怎样复核真实合并记录？</summary>

项目先启用 `branchCheck`。由流水线注入合入前目标提交 `BASE_SHA`、目标分支引用 `TARGET_REF`（例如 `refs/remotes/origin/dev`）和待验提交 `HEAD_SHA`。在干净的检出目录中执行。

```sh
set -eu
export PATH="$PWD/quality-tools/node_modules/.bin:$PATH"
test "$(git rev-parse HEAD)" = "$HEAD_SHA"
test "$(git rev-parse --verify --end-of-options "${TARGET_REF}^{commit}")" = "$HEAD_SHA"
java-standards doctor --json
java-standards commit check --range "${BASE_SHA}..${TARGET_REF}" --json > merge-report.json
node -e 'const r=require("./merge-report.json"); if(!r.ok || r.mainline?.status!=="passed" || r.mainline.head!==process.argv[1]) process.exit(1)' "$HEAD_SHA"
java-standards check --json
java-standards validate --json
```

`mainline.status` 为 `disabled` 或 `not-applicable` 时，受保护分支的第一父链未验证。流水线还需核实批准人、获批源提交、分支权限及远端状态。技术经理通过受保护的 MR 或 PR 合入。

</details>

<details>
<summary>如何升级规则并验证安装包？</summary>

1. 阅读[变更记录](./CHANGELOG.md)，以 `--save-exact` 安装批准版本。
2. 运行 `java-standards update --hook` 预览受管文件差异，未选钩子时省略 `--hook`。按计划确认补齐缺项，已有项目定制内容需人工复核。
3. 重跑插件预检、配置诊断、提交正反例和流水线复核。保留历史修复记录，核对当前源码仍包含在 `execution.checkedFiles` 中。

本包维护者可在源码仓库运行 `npm ci --ignore-scripts`、`npm run verify` 和 `npm run test:maven`。最后一项需要已预热的 Maven 缓存。

</details>

[第三方组件说明](./THIRD_PARTY_NOTICES.md) · [问题反馈](https://github.com/ChenyCHENYU/java-standards/issues)
