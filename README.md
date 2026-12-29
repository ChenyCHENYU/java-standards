# Java Standards

[![npm](https://img.shields.io/npm/v/@robot-admin/java-standards.svg)](https://www.npmjs.com/package/@robot-admin/java-standards)
[![Node.js](https://img.shields.io/badge/Node.js-22%2B-31784a)](https://nodejs.org/)
[![Maven](https://img.shields.io/badge/Maven-3.9-31558c)](https://maven.apache.org/)

`@robot-admin/java-standards` 为 Java 8 与 Maven 工程提供编码规范、Git 提交检查和项目级规则扫描。开发人员在提交前可以看到文件、行号、规则编号及修复建议。技术负责人可以在受控流水线复查实际候选提交。

**独立安装即可使用。** 不依赖 AI 助手、代码生成器、MCP 或 Gate。安装 npm 包本身不会修改 POM、Git 配置或业务源码。

[首次接入](#首次接入) · [成员入场](#成员入场) · [日常开发](#日常开发) · [流水线复核](#流水线复核) · [规则目录](https://github.com/ChenyCHENYU/java-standards/blob/main/docs/scan.md) · [提交与分支](https://github.com/ChenyCHENYU/java-standards/blob/main/docs/git.md)

为兼容已接入的项目，Checkstyle 和 SpotBugs 配置注释、PMD 规则集名称沿用原有的 `wl-skills-bd` 标识。独立检查无需安装 BD。

## 适用范围

| 环节     | 工具做什么                                                         | 完成标准                                               |
| -------- | ------------------------------------------------------------------ | ------------------------------------------------------ |
| 工程准备 | 解析根 POM 和本地父子模块，预览 Maven profile、IDE 配置和 Git 钩子 | 模块与继承关系可确认，无同名配置冲突                   |
| 开发自查 | 在临时目录中运行 Checkstyle、PMD、Spotless 和五项文件级规则        | 报告可定位到原文件，检查前后源码保持不变               |
| Git 提交 | `pre-commit` 检查即将提交的 Java 内容，`commit-msg` 核对标题与模块 | 错误被拦截，修正并重新暂存后可复查                     |
| 合并评审 | 扫描跨文件规则，复核提交范围和合并记录                             | 报告覆盖完整，阻断问题已解决。构建、单测与审批另行验收 |

**环境要求**　Node.js 22 及以上、npm、Git、Maven 3.9 和 JDK 8。推荐使用 Node.js 24。先运行 `mvn -v` 核实实际 JDK。机器装有多个 JDK 时，可将 `WL_BUILD_JAVA_HOME` 指向 JDK 8 安装目录。当前 Spotless 基线与部分较新 JDK 的编译器接口不兼容。

## 首次接入

由项目维护人在包含根 `pom.xml` 的仓库目录执行。以下示例使用 POSIX 终端，PowerShell 可直接调用 `node quality-tools/node_modules/@robot-admin/java-standards/bin/java-standards.js`。

### 1. 安装并预检

```sh
npm install --prefix quality-tools --save-dev --save-exact @robot-admin/java-standards@1.0.0
JS=./quality-tools/node_modules/.bin/java-standards
"$JS" prepare --online
```

首次预检允许 Maven 按本机仓库配置下载公开插件。已准备好缓存时运行 `"$JS" prepare` 离线复查。工具使用包含 import 的隔离样例核对检查器和报告，工程源码仍需单独检查。

### 2. 核对计划并写入

```sh
"$JS" init --hook --scopes base,orders
```

把 `base,orders` 换成已约定的模块标识。检查计划中的模块、POM、文件路径及原有钩子。确认无误后，使用相同参数并附上本次输出的 `planHash`。

```sh
"$JS" init --hook --scopes base,orders --confirm --plan-hash "实际的planHash"
git diff -- pom.xml
git status --short
```

请先把 `实际的planHash` 替换成实际值。配置变化后须重新预览。重复运行相同的预览命令，`--json` 输出中的 `actions` 应为空。已有自定义钩子时去掉 `--hook`，由维护人将检查接到原有入口，保留所有原检查和失败退出码。

| 项目文件                                          | 维护内容                                                   |
| ------------------------------------------------- | ---------------------------------------------------------- |
| `quality-tools/package.json`、`package-lock.json` | 工具版本和依赖完整性                                       |
| `quality-tools/java-standards.json`               | 提交模块清单及是否检查个人分支                             |
| `pom.xml`                                         | 检查、静态分析、测试、兼容审计四个 Maven profile，按需启用 |
| `.github/java-quality/`、`.editorconfig`          | 共享规则、IDEA 配置说明和项目检查入口                      |
| `.githooks/pre-commit`、`.githooks/commit-msg`    | 选择 `--hook` 后生成的两个入口                             |

将上述受管文件纳入版本管理，忽略 `quality-tools/node_modules/` 和 Maven 构建产物。模块清单只登记实际使用的 scope。需要自动执行 `dev-工号-模块` 命名检查时再将 `branchCheck` 设为 `true`。

### 3. 激活并验证

```sh
"$JS" hooks enable
"$JS" hooks enable --confirm
"$JS" doctor --hook
"$JS" check
"$JS" commit validate --message 'feat(base): 增加服务状态查询'
```

激活前先检查脚本内容。激活只调整当前仓库的本地 Git 配置。遇到其他活动钩子会停止，避免覆盖已有流程。`doctor` 核对安装和配置，不会替你执行提交或推送。用一个违规样例和修复后的同一文件分别验证真实钩子。

## 成员入场

使用已接入的仓库时，先核对工具脚本并恢复锁定版本。脚手架已经生成 `quality-tools/setup.cjs` 的项目执行 `node quality-tools/setup.cjs` 即可。手工接入的仓库按下列方式恢复。

```sh
npm ci --prefix quality-tools --ignore-scripts
JS=./quality-tools/node_modules/.bin/java-standards
"$JS" prepare
"$JS" hooks enable --confirm
"$JS" doctor --hook
```

新成员无需重新运行 `init`。首次使用缺少 Maven 插件时改用 `prepare --online`。没有选择钩子的项目跳过激活，并用 `doctor` 诊断。

## 日常开发

| 何时执行                           | 命令                                                                        |
| ---------------------------------- | --------------------------------------------------------------------------- |
| 查看工程源码问题                   | `node .github/java-quality/check.cjs`                                       |
| 确认本次提交快照                   | `git hook run pre-commit` 或 `node .github/java-quality/check.cjs --staged` |
| 按文件、行号和问题类别查看修复建议 | `"$JS" advise`                                                              |
| 核对普通提交说明                   | `"$JS" commit validate --message 'fix(orders): 修复空列表分页异常'`         |
| 核对个人分支                       | `"$JS" branch --name dev-123-orders`                                        |
| 核对项目级规则                     | `"$JS" validate --json`                                                     |

普通标题采用 `type(scope): message`，半角括号与冒号，冒号后一个空格，**首行最多 100 个字符**。scope 取自项目登记。名称校验不代表获得分支权限。

如果已经修改文件但仍被提交检查拦截，请用 `git diff --cached` 检查暂存内容。确认修改后重新暂存再检查。自动格式化需主动运行 `mvn -Pwl-quality spotless:apply`，该命令会修改工作区，应先审阅待提交内容。

## 流水线复核

CI 从受控来源安装固定版本，针对候选提交独立运行。下面的 `BASE_SHA`、`HEAD_SHA` 应由作业注入，两个提交须在本地可解析。使用全新的报告目录并保留每条命令的退出码。

```sh
set -eu
JS=./quality-tools/node_modules/.bin/java-standards
"$JS" doctor --json
"$JS" commit check --range "${BASE_SHA}..${HEAD_SHA}" --json
"$JS" check --json
"$JS" validate --json
```

`validate` 产生 B1 至 B34 的项目级静态报告。解析时核对 `ok`、`coverage.scanComplete`、`execution.checkedFiles` 和问题清单。缺少输入、部分扫描或工具失败不能当作通过。应由 CI 绑定提交号、规则版本和报告摘要。已有 Gate 作业须明确调用本包并识别报告格式，安装本包不会自动配置服务器、合并请求或审批。

| 退出码 | 含义                                                                             |
| ------ | -------------------------------------------------------------------------------- |
| 0      | 命令成功。暂存区没有 Java 变更时检查标为 `skipped`。初始化预览成功也不代表已写入 |
| 1      | 发现阻断问题、提交不合规或接入条件未满足                                         |
| 2      | 参数、输入或运行环境无效，或扫描不完整                                           |

## 规则维护与升级

1. 评审新版本和 [变更记录](https://github.com/ChenyCHENYU/java-standards/blob/main/CHANGELOG.md)，用 `npm install --prefix quality-tools --save-dev --save-exact` 安装指定版本。
2. 执行 `"$JS" update --hook` 查看受管文件差异。缺项按计划确认后补齐。已有同名配置发生差异时先人工核对，工具不会强制覆盖项目定制。
3. 重跑 `prepare`、`doctor --hook`、提交正反例和流水线复核。把规则、POM 与版本锁放进同一次评审。

Maven profile 及各项规则的判断条件见[规则目录](https://github.com/ChenyCHENYU/java-standards/blob/main/docs/scan.md)。扫描基于可见源码，动态 SQL、运行期授权和外部依赖仍需业务用例验证。项目没有隔离字段时无需添加公司或租户字段。删除策略按业务约定选择。

## 维护者验证

```sh
npm ci --ignore-scripts
npm run verify
npm run test:maven
```

`verify` 包含 Node 测试、安装包内容检查和离线安装验证。`test:maven` 需要预热 Maven 缓存，使用临时 Git 仓库验证提交钩子、修复建议和重新暂存。两者均不向远端提交或推送。

[第三方组件说明](https://github.com/ChenyCHENYU/java-standards/blob/main/THIRD_PARTY_NOTICES.md)
