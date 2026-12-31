# Java 工程的 Git 检查

在工程根目录执行下列命令。若工具安装在 `quality-tools`，可将命令中的 `java-standards` 换成 `./quality-tools/node_modules/.bin/java-standards`。

## 登记模块

单模块工程在 `quality-tools/java-standards.json` 登记模块名。

```json
{
  "schemaVersion": 1,
  "scopes": ["base"],
  "branchCheck": false,
  "requireDetailSeparator": false
}
```

多模块工程可填 `["base", "labReport", "order-item"]`。名称以小写英文字母开头，可含英文字母、数字和连接各段的短横线。模块名区分大小写，不能重复。提交标题和个人分支共用这份清单。

## 核对提交标题

```sh
java-standards commit validate --message 'feat(base): 增加服务状态查询'
java-standards commit validate --file ./message.txt
```

普通标题用 `type(scope): message`，括号和冒号写半角，冒号后留一个空格。首行上限为 100 个 Unicode 码点，包含前缀、空格和标点。第二行起的正文单独书写。

| 字段      | 填写方式                                                                                                            |
| --------- | ------------------------------------------------------------------------------------------------------------------- |
| `type`    | 选择 `feat`、`fix`、`perf`、`refactor`、`docs`、`test`、`style`、`build`、`ci`、`chore` 或 `revert`                 |
| `scope`   | 填写 `scopes` 中已登记的模块名                                                                                      |
| `message` | 用中文写清功能和改动。可写“修复分页切换后选中行错位”或“分页选择-修复切页后选中行错位”。空说明和只写“修改”都会被拦截 |

1.0.1 检查说明中含汉字且首尾没有多余空白。只写“修改”或全英文说明会被拦截。是否准确说明改动由评审人核对。`requireDetailSeparator` 默认为 `false`，可同时使用自然句和“功能点-具体修改”。设为 `true` 时，首个短横线前后都要有内容，不能紧邻空格。启用前用相同的样例核对前端、后端及 Gate 的生效配置。

`--message` 用于预检普通标题。`commit-msg` 钩子使用 `--file`，读取 Git 传入的消息文件，同时核对当前是否正在合并。只输入合并标题无法通过检查。

## 核对个人分支

```sh
java-standards branch --name dev-123-base
java-standards branch
```

第一条检查指定名称，第二条读取当前分支。两条命令都会按 `dev-工号-模块` 检查数字工号和登记模块。分支名符合要求后，仍需核对本人是否有权在该分支提交。

新工程默认关闭自动分支检查。团队采用上述命名后，将 `branchCheck` 改为 `true`。`commit-msg` 会要求普通提交来自个人分支，禁止在 `dev`、`sit`、`uat`、`pre`、`prd`、`prod`、`main` 和 `master` 直接提交。关闭自动检查时，提交标题和真实合并检查仍生效。

## 复查合并和范围

```sh
java-standards commit check --range origin/dev..HEAD
java-standards commit check --range HEAD~1..HEAD
```

第一条检查当前提交相对本地 `origin/dev` 新增的全部提交。第二条以当前提交的第一父为起点，若当前提交是合并，也会检查本次带入的个人提交。起点和终点都必须能在本地解析。使用两点范围，起点本身不计入。

| 合入目标 | 合并标题示例                             | 父提交顺序                          |
| -------- | ---------------------------------------- | ----------------------------------- |
| `dev`    | `Merge branch 'dev-123-base' into 'dev'` | 合入前的 `dev`，获批个人分支头      |
| `sit`    | `Merge branch 'dev' into 'sit'`          | 合入前的 `sit`，获批的 `dev` 分支头 |

合并必须有两个不同的父提交，使用 `Merge branch '<源分支>' into '<目标分支>'`。个人分支不能越过 `dev` 直接进入 `sit`。其他环境的合入路径由项目审批流程确定。

- 提交前，钩子核对当前分支、`HEAD` 和 `MERGE_HEAD`。有本地 `origin/目标分支` 记录时，受保护分支的第一父必须与它一致。第二父优先核对 `origin/源分支`，缺少该记录时核对本地源分支。
- 检查历史时，工具读取各提交的标题及实际父提交。`branchCheck` 开启且范围终点为受保护分支名或检出该分支的 `HEAD` 时，工具还沿第一父链核对新增记录，拦截其中夹入的普通提交。此时起点应为合入前的目标提交。CI 使用分离头指针时，请直接指定目标分支引用，例如 `<合入前提交号>..origin/dev`。
- 1.0.1 的范围报告返回 `mainline.base`、`mainline.head` 和 `mainline.status`。未启用分支检查为 `disabled`，个人分支为 `not-applicable`，均未验证受保护分支。启用后终点仅给提交号或相对版本时为 `invalid-target`，受保护分支空范围或第一父链不合规为 `failed`。只有 `passed` 且报告整体 `ok` 为真、目标和提交号一致时，才能判定当前范围内的第一父链检查通过。无法读取 Git 记录时报告失败，缺失状态不得当作成功。
- 本地检查不会拉取远端、提交或推送。远端最新状态、审批人、获批源和目标提交号、合并内容及分支保护权限需在受控流程中另行复核。历史分支可能已前移或删除，仅凭合并标题和两个父提交无法证明当时的审批状态。
