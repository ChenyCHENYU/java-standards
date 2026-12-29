# Java 检查范围与规则

## 按场景选择命令

在工程根目录执行。若安装在 `quality-tools`，可把 `java-standards` 换为 `./quality-tools/node_modules/.bin/java-standards`。

| 目的           | 命令                             | 实际输入和结果                                                                     |
| -------------- | -------------------------------- | ---------------------------------------------------------------------------------- |
| 验证工具链     | `java-standards prepare`         | 用包含 import 的隔离样例执行 Maven 检查，默认离线。首次需要下载依赖时加 `--online` |
| 提交前复查     | `java-standards check --staged`  | 从 Git 索引读取新增、修改和类型变化的 Java 文件。部分暂存时只读将要提交的内容      |
| 查看修改建议   | `java-standards advise`          | 重新检查暂存区，在同一文件、行号和问题类别内合并提示，保留原规则编号               |
| 检查工程源码   | `java-standards check`           | 检查登记的 Maven 模块中 `src/main/java` 和 `src/test/java` 下的源码                |
| 检查跨文件规则 | `java-standards validate --json` | 用 Node.js 扫描当前工作区，输出 B1 到 B34 的完整报告。可用 `--target` 指定根目录   |

`check` 和 `advise` 需要先完成 `init` 接入。程序在临时工程中使用包内 POM 和规则检查 UTF-8 副本，结束后清理副本，保留源码和 Git 索引。暂存检查还会核对工程 POM、检查入口和规则文件的暂存版本，遇到冲突、配置漂移或未登记目录的 Java 文件会停止。没有待检查的 Java 文件时，暂存检查返回 `skipped`。

工具链基线为 JDK 8、Checkstyle 9.3、PMD 7.17.0 和 Spotless Maven 插件 2.30.0。若出现 `JCImport.getQualifiedIdentifier` 等兼容性错误，将 `WL_BUILD_JAVA_HOME` 指向本机 JDK 8 安装目录后重试 `prepare`。环境检查会验证 Maven 目标执行记录、报告版本、输入清单和故意违规的对照样例。

`check` 检查格式、Checkstyle 和 PMD，并执行 B13、B15、B19、B25、B34 五项文件级规则。格式差异及阻断清单中的问题会阻止提交。阻断清单见 [java-blocking-rules.json](../assets/java-blocking-rules.json)。SpotBugs、单元测试和覆盖率需要在实际构建中另行验证。

## 阅读全量报告

`validate` 读取 Java 源码、Mapper XML、POM、YAML、properties、SQL 和可选的 `docs/db-spec/*.json`。默认排除 Git 元数据、依赖目录、构建产物和根目录的 `.github/java-quality` 模板。单个输入文件上限为 2 MiB，使用 UTF-8。扫描不连接数据库、不执行项目构建。

- `coverage.status` 为 `complete` 表示扫描已完成。即使发现阻断问题，扫描本身仍可完成，需结合 `ok`、`issues` 和退出码判断。
- `execution.checkedFiles` 是实际读取的文件，`execution.executedRules` 是本次执行的规则。某些规则只有在项目包含相应技术或文件时才会产生发现。
- 缺少有效 Java 输入、遇到符号链接、文件超限、读取失败或关键 XML、表定义解析失败时会返回 `partial`。请查看 `coverage.partialRules`。
- 退出码 `0` 表示检查通过或没有待检查的暂存 Java 文件，`1` 表示发现阻断问题，`2` 表示检查未完成或输入无效。
- 跨文件静态分析无法确认动态代理、反射、外部依赖和运行期条件。请结合真实编译、应用启动和数据库测试验证。事务分析的深度、节点预算和未解析数量见 `execution.transactionAnalysis`。

## B1 到 B34 的判断条件

表中的“提示”对应 `warn`，“阻断”对应 `error`。本版本不自动应用其他工具的豁免或项目私有配置。

| 编号 | 检查内容                                                                                                              | 级别 |
| ---- | --------------------------------------------------------------------------------------------------------------------- | ---- |
| B1   | Controller 映射方法及所属类未见 `@PreAuthorize`，需核实公开访问策略和其他授权方式                                     | 阻断 |
| B2   | Controller 映射方法缺少 OpenAPI 3 `@Operation`                                                                        | 提示 |
| B3   | Mapper 查询使用 `SELECT *` 或表别名星号                                                                               | 阻断 |
| B4   | Mapper 使用 `${…}` 文本替换，需核对参数绑定                                                                           | 阻断 |
| B5   | Service 写入口缺少可识别的事务边界或事务委托                                                                          | 阻断 |
| B6   | 单目录 Java 文件超过 20 个提示，超过 30 个阻断                                                                        | 分级 |
| B7   | 查询中出现租户范围字段却未见对应条件，或查询方法未使用传入的范围参数                                                  | 提示 |
| B8   | 业务层直接抛出 `Exception` 或 `RuntimeException`                                                                      | 提示 |
| B9   | 类、接口或枚举所在文件超过 500 行                                                                                     | 提示 |
| B10  | 方法超过 80 行                                                                                                        | 阻断 |
| B11  | 按分支和逻辑表达式估算的方法圈复杂度超过 10                                                                           | 阻断 |
| B12  | Service 业务方法或 Mapper 方法缺少有效 Javadoc 正文                                                                   | 提示 |
| B13  | Redis 写入缺少过期时间参数                                                                                            | 阻断 |
| B14  | 识别到自行加锁、双参数 `setIfAbsent` 或至少 10 分钟的长任务锁                                                         | 阻断 |
| B15  | 发现全量键查询或清库命令                                                                                              | 阻断 |
| B16  | 使用 JDK 原生 Redis 序列化器                                                                                          | 提示 |
| B17  | 执行清表、删表或无限定范围的删除。测试源码只提示                                                                      | 分级 |
| B18  | UPDATE、DELETE 缺少有效范围，或所有筛选条件均可省略。Wrapper 范围不明、引用片段待核实、忽略 Mapper 单行更新结果时提示 | 分级 |
| B19  | `saveBatch` 显式批量大小超过 1000                                                                                     | 提示 |
| B20  | 事务调用链中同步访问消息系统或 HTTP 服务。分析超预算时提示                                                            | 分级 |
| B21  | HTTP 调用未见超时配置，需核对客户端统一设置                                                                           | 提示 |
| B22  | Controller 使用 Swagger 2 时提示，同类混用 OpenAPI 3 时阻断                                                           | 分级 |
| B23  | Service 有注入标记且依赖字段超过 10 个                                                                                | 提示 |
| B24  | 使用 `@PreAuthorize` 却未在生产源码中找到方法授权启用配置                                                             | 阻断 |
| B25  | 敏感字段可能进入 Lombok `@ToString` 输出                                                                              | 阻断 |
| B26  | Mapper 注册、泛型接口、namespace、资源路径、重复列、双花括号绑定或可选参数缺失时的 SQL 括号异常                       | 阻断 |
| B27  | 本项目 POM 已管理的依赖再次显式指定版本                                                                               | 阻断 |
| B28  | 同一扫描范围存在多个 `MetaObjectHandler` 组件且没有唯一的 `@Primary`                                                  | 阻断 |
| B29  | `PageDTO` 中显式分页设置与内置基线冲突                                                                                | 阻断 |
| B30  | Controller 的 HTTP 方法与完整路径冲突，且无法证明请求媒体类型互斥                                                     | 阻断 |
| B31  | 数据库表定义重复、字段重复、使用 `is_` 前缀，或代码引用同前缀但未登记的表                                             | 阻断 |
| B32  | 请求 DTO 缺少可识别的反序列化入口时阻断，返回 DTO 需核对消费者时提示                                                  | 分级 |
| B33  | 有限批次的单时间水位查询可能重复或漏行                                                                                | 提示 |
| B34  | Spring 直接组件有多个显式构造器，未见无参构造或明确构造注入入口                                                       | 阻断 |

## 项目约定的适用范围

- **数据范围与删除方式**。没有隔离字段的项目可以直接按业务键查询、更新和删除。B7 仅在存在明确线索时提示，B17 和 B18 核对操作范围。程序不强制公司字段、逻辑删除、特定主键名或版本列。动态 SQL 需用项目真实参数复核。
- **依赖与扩展点**。B27 只追溯当前项目及本地可匹配的父 POM 中直接声明的 `dependencyManagement`，不下载外部 BOM。B28 按可见组件判断，外部框架提供的 Bean、条件装配和委托调用需要容器测试。多个独立应用宜分别指定根目录。
- **分页**。B29 使用 `current=1`、`size=10`、`maxSize=200` 作为比较基线，只核对源码可识别的显式值。
- **表结构**。B31 在存在 `docs/db-spec/*.json` 时核对，例如 `{"tables":[{"name":"demo_item","fields":["id","name"]}]}`。它按表名前缀检查代码引用，不验证线上数据库、外部契约或完整字段属性。
