"use strict";

const crypto = require("node:crypto");
const path = require("node:path");
const rules = require("./rules.json");
const { javaMethods, maskJava } = require("./java-source");
const { wrapperWrites } = require("./wrapper-updates");
const { executableSql } = require("./java-sql");
const { discardedMapperUpdates } = require("./mapper-updates");
const { springConstructorRisks } = require("./spring-constructors");
const { cursorQueryRisks } = require("./watermark-query");
const {
  parseMapperStatements,
  duplicateMapperColumns,
} = require("./mapper-sql");

const { policyRisks } = require("./data-policy");
const stripJava = maskJava;
const pagination = Object.freeze({
  defaultCurrent: 1,
  defaultSize: 10,
  maxSize: 200,
});
const DEFAULT_THRESHOLDS = Object.freeze({
  classLines: 500,
  methodLines: 80,
  cyclomaticComplexity: 10,
  directoryWarn: 20,
  directoryError: 30,
});

function lineOffsets(content) {
  const offsets = [0];
  for (let index = 0; index < content.length; index += 1)
    if (content[index] === "\n") offsets.push(index + 1);
  return offsets;
}

function lineAt(offsets, index) {
  let low = 0;
  let high = offsets.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (offsets[middle] <= index) low = middle + 1;
    else high = middle - 1;
  }
  const lineIndex = Math.max(0, high);
  return { line: lineIndex + 1, col: index - offsets[lineIndex] + 1 };
}

function fingerprint(issue) {
  return crypto
    .createHash("sha256")
    .update([issue.rule, issue.file, issue.line, issue.message].join("\u0000"))
    .digest("hex");
}

function issue(rule, file, line, col, message, overrides = {}) {
  const definition = rules[rule];
  const value = {
    rule,
    severity: definition ? definition.severity : "error",
    file,
    line,
    col,
    endLine: line,
    message,
    standard: definition ? definition.title : "tooling",
    ...overrides,
  };
  value.fingerprint = fingerprint(value);
  return value;
}

function stripXmlComments(content) {
  return content.replace(/<!--[\s\S]*?-->/g, (match) =>
    match.replace(/[^\n]/g, " "),
  );
}

function methodDeclarations(content) {
  const offsets = lineOffsets(content);
  return javaMethods(content).methods.map((method) => ({
    ...method,
    startLine: method.line,
    endLine: lineAt(offsets, method.bodyEnd).line,
  }));
}

function skipJavaTrivia(content, start = 0) {
  let index = start;
  while (index < content.length) {
    if (/\s/.test(content[index])) {
      index += 1;
      continue;
    }
    if (content.startsWith("//", index)) {
      const end = content.indexOf("\n", index + 2);
      index = end < 0 ? content.length : end + 1;
    } else if (content.startsWith("/*", index)) {
      const end = content.indexOf("*/", index + 2);
      index = end < 0 ? content.length : end + 2;
    } else break;
  }
  return index;
}

function mappingAnnotations(annotations) {
  // 词法屏蔽保持原始索引；路由正则/注释内的括号不能截断注解参数。
  const code = stripJava(annotations);
  const matcher = /@(Request|Get|Post|Put|Delete|Patch)Mapping\b/g;
  const result = [];
  let match;
  while ((match = matcher.exec(code)) !== null) {
    const start = skipJavaTrivia(annotations, matcher.lastIndex);
    let argumentsText;
    if (code[start] === "(") {
      let depth = 1;
      let end = start + 1;
      for (; end < code.length && depth > 0; end += 1) {
        if (code[end] === "(") depth += 1;
        else if (code[end] === ")") depth -= 1;
      }
      if (depth !== 0) continue;
      argumentsText = annotations.slice(start + 1, end - 1);
      matcher.lastIndex = end;
    }
    result.push({ name: match[1], argumentsText });
  }
  return result;
}

function mappingOptions(argumentsText = "", springMediaType) {
  const code = stripJava(argumentsText);
  const parameters = [];
  let start = 0;
  let depth = 0;
  for (let index = 0; index <= code.length; index += 1) {
    if (index === code.length || (code[index] === "," && depth === 0)) {
      parameters.push({ start, end: index });
      start = index + 1;
    } else if (/[({\[]/.test(code[index])) depth += 1;
    else if (/[)}\]]/.test(code[index])) depth -= 1;
  }
  // 只接受顶层参数名，不能把 name/headers 的字符串或注释里的 value= 当路径。
  let candidate = argumentsText.slice(0, parameters[0].end);
  let consumes;
  let headers = false;
  for (const parameter of parameters) {
    const assigned = /^\s*(value|path|consumes|headers)\s*=/.exec(
      code.slice(parameter.start, parameter.end),
    );
    if (!assigned) continue;
    const value = argumentsText.slice(
      parameter.start + assigned[0].length,
      parameter.end,
    );
    if (assigned[1] === "headers") headers = true;
    else if (assigned[1] === "consumes")
      consumes =
        consumes === undefined
          ? mappingValues(value, true, springMediaType)
          : null;
    else candidate = value;
  }
  // headers 可能附加 Content-Type；未声明才继承类级约束，未知表达式不能当成未声明。
  return {
    paths: mappingValues(candidate) || [""],
    consumes: headers ? null : consumes,
  };
}

const SPRING_MEDIA_TYPES = new Map([
  ["APPLICATION_JSON_VALUE", "application/json"],
  ["APPLICATION_FORM_URLENCODED_VALUE", "application/x-www-form-urlencoded"],
  ["MULTIPART_FORM_DATA_VALUE", "multipart/form-data"],
  ["APPLICATION_XML_VALUE", "application/xml"],
  ["TEXT_PLAIN_VALUE", "text/plain"],
]);

function mappingValues(candidate, media = false, springMediaType = false) {
  let index = skipJavaTrivia(candidate);
  const array = candidate[index] === "{";
  if (array) index = skipJavaTrivia(candidate, index + 1);
  const values = [];
  while (index < candidate.length && (!array || candidate[index] !== "}")) {
    const token = candidate.slice(index);
    const literal = /^"((?:\\.|[^"\\])*)"/.exec(token);
    const constant =
      !literal &&
      media &&
      /^(org\.springframework\.http\.)?MediaType\.(\w+)/.exec(token);
    const value = literal
      ? literal[1]
      : constant &&
        (constant[1] || springMediaType) &&
        SPRING_MEDIA_TYPES.get(constant[2]);
    // 拼接、外部常量、通配、否定、参数或部分未知的数组均不能证明互斥。
    if (
      typeof value !== "string" ||
      (media && !/^[a-z0-9.+_-]+\/[a-z0-9.+_-]+$/i.test(value))
    )
      return null;
    values.push(media ? value.toLowerCase() : value);
    index = skipJavaTrivia(candidate, index + (literal || constant)[0].length);
    if (!array || candidate[index] !== ",") break;
    index = skipJavaTrivia(candidate, index + 1);
  }
  if (array) {
    if (candidate[index] !== "}") return null;
    index = skipJavaTrivia(candidate, index + 1);
  }
  return index === candidate.length && values.length > 0 ? values : null;
}

function methodMappingDescriptors(annotations, springMediaType, classConsumes) {
  const result = [];
  for (const mapping of mappingAnnotations(annotations)) {
    const methods =
      mapping.name === "Request"
        ? [
            ...stripJava(mapping.argumentsText || "").matchAll(
              /RequestMethod\.(GET|POST|PUT|DELETE|PATCH)/g,
            ),
          ].map((value) => value[1])
        : [mapping.name.toUpperCase()];
    const options = mappingOptions(mapping.argumentsText, springMediaType);
    const consumes =
      options.consumes === undefined ? classConsumes : options.consumes;
    for (const method of methods.length > 0 ? methods : ["ANY"]) {
      for (const mappingPath of options.paths)
        result.push({ method, path: mappingPath, consumes });
    }
  }
  return result;
}

function normalizeEndpointPath(classPath, methodPath) {
  const joined = [classPath, methodPath]
    .map((value) =>
      String(value || "")
        .trim()
        .replace(/^\/+|\/+$/g, ""),
    )
    .filter(Boolean)
    .join("/");
  return joined ? `/${joined}`.replace(/\/{2,}/g, "/") : "/";
}

function collectControllerEndpoints(contents, diagnostics) {
  const endpoints = [];
  for (const [rel, content] of contents) {
    if (
      !rel.endsWith("Controller.java") ||
      !/class\s+\w*Controller\b/.test(content)
    )
      continue;
    const code = stripJava(content);
    const classIndex = code.search(/class\s+\w*Controller\b/);
    const springMediaType =
      /\bimport\s+org\.springframework\.http\.MediaType\s*;/.test(code) &&
      !/\b(?:class|interface|enum|record)\s+MediaType\b/.test(code);
    const classMapping = mappingAnnotations(
      annotationBlockBefore(content, classIndex),
    ).find((item) => item.name === "Request");
    const classOptions = mappingOptions(
      classMapping?.argumentsText,
      springMediaType,
    );
    let cursor = 0;
    let boundary = -1;
    let parentheses = 0;
    for (const method of methodDeclarations(content)) {
      if (method.visibility !== "public") continue;
      const methodOffset = method.start;
      // 一次向前寻找声明边界，支持多行注解且不为每个方法重扫全部源码。
      for (; cursor < methodOffset; cursor += 1) {
        if (code[cursor] === "(") parentheses += 1;
        else if (code[cursor] === ")")
          parentheses = Math.max(0, parentheses - 1);
        else if (parentheses === 0 && /[{};]/.test(code[cursor]))
          boundary = cursor;
      }
      const mappings = methodMappingDescriptors(
        content.slice(boundary + 1, methodOffset),
        springMediaType,
        classOptions.consumes,
      );
      for (const mapping of mappings) {
        for (const classPath of classOptions.paths) {
          endpoints.push({
            consumes: mapping.consumes,
            method: mapping.method,
            path: normalizeEndpointPath(classPath, mapping.path),
            file: rel,
            line: method.startLine,
            handler: method.name,
          });
        }
      }
    }
  }
  endpoints.sort(
    (left, right) =>
      left.path.localeCompare(right.path) ||
      left.method.localeCompare(right.method) ||
      left.file.localeCompare(right.file) ||
      left.line - right.line,
  );
  if (diagnostics) checkDuplicateControllerEndpoints(endpoints, diagnostics);
  return endpoints.map(({ consumes, ...endpoint }) => endpoint);
}

function checkDuplicateControllerEndpoints(endpoints, output) {
  const byPath = new Map();
  for (const endpoint of endpoints) {
    const previous = byPath.get(endpoint.path) || [];
    const first = previous.find(
      (other) =>
        (other.method === endpoint.method ||
          other.method === "ANY" ||
          endpoint.method === "ANY") &&
        (!other.consumes ||
          !endpoint.consumes ||
          other.consumes.some((type) => endpoint.consumes.includes(type))),
    );
    // 同路径允许多个互斥条件，后续声明必须与此前所有候选比较。
    previous.push(endpoint);
    byPath.set(endpoint.path, previous);
    if (!first) continue;
    const key = `${endpoint.method} ${endpoint.path}`;
    output.push(
      issue(
        "B30",
        endpoint.file,
        endpoint.line,
        1,
        `Controller 路由重复：${key} 已由 ${first.file}:${first.line}#${first.handler} 声明`,
      ),
    );
  }
}

/** 邻接 Javadoc 的正文检查；只能证明存在实际说明，不能证明业务语义正确。 */
function hasJavadocSummary(lines, methodStartLine) {
  let end = methodStartLine - 2;
  while (end >= 0 && (!lines[end].trim() || lines[end].trim().startsWith("@")))
    end -= 1;
  if (end < 0 || !lines[end].includes("*/")) return false;
  let start = end;
  while (start >= 0 && !lines[start].includes("/*")) start -= 1;
  if (start < 0 || !lines[start].includes("/**")) return false;
  const body = lines
    .slice(start, end + 1)
    .join("\n")
    .split("/**")[1]
    .split("*/")[0]
    .replace(/^\s*\*[ \t]?/gm, "")
    .replace(
      /(?:^|\s)@(param|return|throws|exception|author|since|see|deprecated)\b[\s\S]*$/,
      "",
    )
    .replace(/<[^>]*>/g, "")
    .trim();
  return body.length > 0;
}

function isPropertyAccessor(method) {
  if (/^(?:get|is)[A-Z]/.test(method.name) && !method.parameters)
    return /^\s*return\s+(?:this\.)?\w+\s*;\s*$/.test(method.body);
  if (!/^set[A-Z]/.test(method.name) || method.returnType !== "void")
    return false;
  const parameter = method.parameters?.match(/^\w+(?:<[^>]+>)?\s+(\w+)$/)?.[1];
  return Boolean(
    parameter &&
    new RegExp(`^\\s*(?:this\\.)?\\w+\\s*=\\s*${parameter}\\s*;\\s*$`).test(
      method.body,
    ),
  );
}

function checkController(content, relFile, output) {
  if (!/class\s+\w*Controller\b/.test(content)) return;
  const code = stripJava(content);
  const classIndex = code.search(/class\s+\w*Controller\b/);
  const classAuthorized =
    classIndex >= 0 && /@PreAuthorize\b/.test(code.slice(0, classIndex));
  for (const method of methodDeclarations(content)) {
    if (method.visibility !== "public") continue;
    const annotations = method.annotations;
    if (
      !/@(?:Get|Post|Put|Delete|Patch)Mapping\b|@RequestMapping\b/.test(
        annotations,
      )
    )
      continue;
    if (!classAuthorized && !/@PreAuthorize\b/.test(annotations)) {
      const message = `接口 ${method.name}() 未检测到 Spring @PreAuthorize。本规则未核实其他授权机制，请按项目权限和公开接口清单验证，勿直接替换权限框架`;
      output.push(issue("B1", relFile, method.startLine, 1, message));
    }
    if (!/@Operation\b/.test(annotations)) {
      output.push(
        issue(
          "B2",
          relFile,
          method.startLine,
          1,
          `Controller 接口 ${method.name}() 缺 OpenAPI 3 @Operation`,
        ),
      );
    }
  }
}

function findCallText(content, startIndex) {
  const openIdx = content.indexOf("(", startIndex);
  if (openIdx < 0) return null;
  let depth = 1;
  let i = openIdx + 1;
  while (i < content.length && depth > 0) {
    if (content[i] === "(") depth += 1;
    else if (content[i] === ")") depth -= 1;
    i += 1;
  }
  if (depth !== 0) return null;
  return content.slice(openIdx, i);
}

function countCommasInCallArgs(callText) {
  if (!callText) return -1;
  let depth = 0;
  let commas = 0;
  let started = false;
  for (let i = 0; i < callText.length; i += 1) {
    const c = callText[i];
    if (c === "(") {
      depth += 1;
      started = true;
    } else if (c === ")") {
      depth -= 1;
      if (depth === 0 && started) break;
    } else if (c === "," && depth === 1 && started) {
      commas += 1;
    }
  }
  return commas;
}

function checkRedisNoTtl(content, relFile, output) {
  if (
    !/RedisTemplate|StringRedisTemplate|\.opsFor(Value|Hash|List|Set|ZSet)\s*\(\s*\)/.test(
      content,
    )
  )
    return;
  const offsets = lineOffsets(content);
  const scrubbed = stripJava(content);
  const opsRegex =
    /\.(opsForValue|opsForHash|opsForList|opsForSet|opsForZSet)\s*\(\s*\)\s*\.\s*(setIfAbsent|set)\b/g;
  let match;
  while ((match = opsRegex.exec(scrubbed)) !== null) {
    const callText = findCallText(scrubbed, match.index + match[0].length);
    if (!callText) continue;
    const commas = countCommasInCallArgs(callText);
    const pos = lineAt(offsets, match.index);
    if (commas < 2) {
      output.push(
        issue(
          "B13",
          relFile,
          pos.line,
          pos.col,
          `Redis ${match[2]}() 调用缺少 TTL 参数（至少 3 个参数：key/value/过期时间）`,
        ),
      );
    }
  }
  const directSetRegex = /\bredisTemplate\s*\.\s*set\b/g;
  while ((match = directSetRegex.exec(scrubbed)) !== null) {
    const callText = findCallText(scrubbed, match.index + match[0].length);
    if (!callText) continue;
    const commas = countCommasInCallArgs(callText);
    const pos = lineAt(offsets, match.index);
    if (commas < 2) {
      output.push(
        issue(
          "B13",
          relFile,
          pos.line,
          pos.col,
          "RedisTemplate.set() 缺少 TTL 参数",
        ),
      );
    }
  }
}

function checkRedisSelfLock(content, relFile, output) {
  const offsets = lineOffsets(content);
  const scrubbed = stripJava(content);
  const patterns = [
    { regex: /\bsetnx\s*\(/gi, label: "setnx" },
    {
      regex: /\.setIfAbsent\s*\(\s*[^,)]+\s*,\s*[^,)]+\s*\)/g,
      label: "setIfAbsent 两参数自实现锁",
    },
  ];
  for (const { regex, label } of patterns) {
    let match;
    while ((match = regex.exec(scrubbed)) !== null) {
      const pos = lineAt(offsets, match.index);
      output.push(
        issue(
          "B14",
          relFile,
          pos.line,
          pos.col,
          `检测到 ${label}，自实现分布式锁不安全（无续期/无重入/无原子释放）；必须用 Redisson RLock`,
        ),
      );
    }
  }
  // B14 扩展：setIfAbsent 三参数 + 长 TTL（>10min）缺 watchdog 续期
  const longTtlRegex =
    /\.setIfAbsent\s*\(\s*[^,)]+\s*,\s*[^,)]+\s*,\s*(\d+)\s*,\s*TimeUnit\.(\w+)\s*\)/g;
  const unitToSeconds = {
    SECONDS: 1,
    MINUTES: 60,
    HOURS: 3600,
    DAYS: 86400,
    MILLISECONDS: 0.001,
    MICROSECONDS: 0.000001,
    NANOSECONDS: 0.000000001,
  };
  let m;
  while ((m = longTtlRegex.exec(scrubbed)) !== null) {
    const value = Number(m[1]);
    const unit = m[2];
    const seconds = value * (unitToSeconds[unit] || 0);
    if (seconds >= 600) {
      const pos = lineAt(offsets, m.index);
      output.push(
        issue(
          "B14",
          relFile,
          pos.line,
          pos.col,
          `setIfAbsent TTL=${value} ${unit}（≥10min）长任务锁：业务超时可能 > 锁超时导致并发执行；用 Redisson RLock + watchdog 自动续期`,
        ),
      );
    }
  }
}

function checkRedisDangerousCommands(content, relFile, output) {
  const offsets = lineOffsets(content);
  const scrubbed = stripJava(content);
  const patterns = [
    { regex: /\.keys\s*\(\s*["'`]?\s*\*\s*["'`]?\s*\)/g, label: 'keys("*")' },
    { regex: /\bFLUSHDB\b/gi, label: "FLUSHDB" },
    { regex: /\bFLUSHALL\b/gi, label: "FLUSHALL" },
  ];
  for (const { regex, label } of patterns) {
    let match;
    while ((match = regex.exec(scrubbed)) !== null) {
      const pos = lineAt(offsets, match.index);
      output.push(
        issue(
          "B15",
          relFile,
          pos.line,
          pos.col,
          `禁用 Redis 命令 ${label}（阻塞主线程或清库）；生产应 rename 或禁用，业务用 SCAN 替代 KEYS`,
        ),
      );
    }
  }
  const literals = maskJava(content, { keepStrings: true });
  const rawPatterns = [
    { regex: /\.keys\s*\(\s*["'`]\s*\*\s*["'`]\s*\)/g, label: 'keys("*")' },
    { regex: /execute\s*\(\s*["'`][^"'`]*FLUSH/gi, label: "execute FLUSH*" },
  ];
  for (const { regex, label } of rawPatterns) {
    let match;
    while ((match = regex.exec(literals)) !== null) {
      const pos = lineAt(offsets, match.index);
      output.push(
        issue(
          "B15",
          relFile,
          pos.line,
          pos.col,
          `禁用 Redis 命令 ${label}（阻塞主线程或清库）；生产应 rename 或禁用`,
        ),
      );
    }
  }
}

function checkRedisJdkSerializer(content, relFile, output) {
  const offsets = lineOffsets(content);
  const scrubbed = stripJava(content);
  const regex = /\bJdkSerializationRedisSerializer\b/g;
  let match;
  while ((match = regex.exec(scrubbed)) !== null) {
    const pos = lineAt(offsets, match.index);
    output.push(
      issue(
        "B16",
        relFile,
        pos.line,
        pos.col,
        "显式使用 JdkSerializationRedisSerializer：二进制不可读、跨语言不兼容、历史 RCE 漏洞；统一 Jackson + JavaTimeModule",
      ),
    );
  }
}

// Check the scope of concrete SQL, without prescribing a schema, physical
// versus logical deletion, version column or optimistic-lock strategy.
function writeScope(sql) {
  const statement = sql.replace(
    /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'/g,
    " ",
  );
  const fixed = statement.replace(
    /<(if|choose|foreach)\b[^>]*>[\s\S]*?<\/\1>/gi,
    " ",
  );
  const where = fixed.match(/\bwhere\b([\s\S]*)/i)?.[1];
  if (where === undefined)
    return /<include\b/i.test(fixed) ? "unknown" : "unbounded";
  const predicate = where
    .replace(/<\/?\w+\b[^>]*>/g, " ")
    .replace(/^\s*>/, "")
    .split(/\b(?:order\s+by|limit|returning)\b/i)[0]
    .replace(/[\s;]+$/g, "")
    .trim();
  if (
    !predicate ||
    /^(?:AND|OR)$/i.test(predicate) ||
    /^\(*\s*(?:1\s*=\s*1|TRUE)\s*\)*(?:\s+OR\b|$)/i.test(predicate)
  )
    return "unbounded";
  return "bounded";
}

function checkSqlWrite(sql, file, position, output) {
  const destructive = /\b(?:TRUNCATE\s+TABLE|DROP\s+TABLE)\b/i.exec(sql);
  const severity = /(?:^|\/)src\/test\//.test(file) ? "warn" : "error";
  if (destructive) {
    output.push(
      issue(
        "B17",
        file,
        position.line,
        position.col,
        "检测到 " + destructive[0] + "，请核实清理范围及执行环境。",
        { severity },
      ),
    );
    return;
  }
  const operation = /\b(UPDATE|DELETE)\b/i.exec(sql)?.[1];
  if (!operation) return;
  const scope = writeScope(sql);
  if (scope === "bounded") return;
  if (scope === "unknown") {
    output.push(
      issue(
        "B18",
        file,
        position.line,
        position.col,
        "写入范围依赖 SQL 引用片段，请核实渲染后的 WHERE。",
        { severity: "warn" },
      ),
    );
    return;
  }
  if (/^delete$/i.test(operation)) {
    output.push(
      issue(
        "B17",
        file,
        position.line,
        position.col,
        "DELETE 未限定删除范围，请核实实际删除条件。",
        { severity },
      ),
    );
  }
  output.push(
    issue(
      "B18",
      file,
      position.line,
      position.col,
      operation.toUpperCase() +
        " 未找到有效 WHERE，或范围完全依赖可选条件，存在全表写风险。",
      { severity },
    ),
  );
}

function checkJavaSqlWriteSafety(content, file, output) {
  const offsets = lineOffsets(content);
  for (const value of executableSql(content)) {
    if (!/^\s*(?:UPDATE|DELETE|DROP|TRUNCATE)\b/i.test(value.sql)) continue;
    checkSqlWrite(value.sql, file, lineAt(offsets, value.index), output);
  }
}

// A name alone cannot prove that isolation is mandatory or that a runtime
// interceptor is active. Only flag a concrete, apparently unused scope value.
function checkJavaTenantAccess(content, relFile, output) {
  if (
    /(?:Test|Tests)\.java$/.test(relFile) ||
    !/\b(?:companyId|tenantId)\b/.test(content)
  )
    return;
  for (const method of methodDeclarations(content)) {
    const parameter = method.parameters.match(
      /\b(?:companyId|tenantId)\b/,
    )?.[0];
    if (!parameter || new RegExp("\\b" + parameter + "\\b").test(method.body))
      continue;
    if (/\b(?:selectById|selectBatchIds|lambdaQuery)\s*\(/.test(method.body))
      output.push(
        issue(
          "B7",
          relFile,
          method.startLine,
          1,
          "查询方法未使用参数 " +
            parameter +
            "，请核实实际数据范围和拦截器配置。",
        ),
      );
  }
}

function checkWrapperWriteSafety(content, relFile, output) {
  if (/(?:Test|Tests)\.java$/.test(relFile)) return;
  const offsets = lineOffsets(content);
  for (const write of wrapperWrites(content)) {
    if (write.conditions.length) continue;
    const pos = lineAt(offsets, write.index);
    output.push(
      issue(
        "B18",
        relFile,
        pos.line,
        pos.col,
        "Wrapper 写入未见明确筛选条件，请复核实际 SQL 和更新范围。",
        { severity: "warn" },
      ),
    );
  }
}

function checkSensitiveToString(content, relFile, output) {
  content = stripJava(content);
  if (!/@ToString\b(?!\.)/.test(content)) return;
  const lines = content.split(/\r?\n/);
  const sensitive =
    /(?:password|passwd|pwd|secret|token|credential|privateKey|idCard|identityNo|bankCard|mobile|phone|email)/i;
  lines.forEach((line, index) => {
    const field = line.match(/\bprivate\s+[\w<>,?.\[\]]+\s+(\w+)\s*;/);
    if (!field || !sensitive.test(field[1])) return;
    const annotations = lines
      .slice(Math.max(0, index - 4), index)
      .concat(line.slice(0, field.index))
      .join("\n")
      .split(/[;{}]/)
      .at(-1);
    if (!/@ToString\.Exclude\b/.test(annotations)) {
      output.push(
        issue(
          "B25",
          relFile,
          index + 1,
          1,
          `疑似敏感字段 ${field[1]} 会进入 Lombok toString；必须 @ToString.Exclude 并配置日志脱敏`,
        ),
      );
    }
  });
}

function checkJacksonTransportDto(content, relFile, output) {
  if (/(?:^|\/)src\/test\//.test(relFile)) return;
  const fileName = path.basename(relFile);
  const isTransportPath = /(?:^|\/)dto\/(?:request|response)(?:\/|$)/i.test(
    relFile,
  );
  const isTransportName =
    /(?:Request|Response|Result)(?:DTO|Dto|VO)\.java$/.test(fileName);
  if (!isTransportPath && !isTransportName) return;

  const scrubbed = stripJava(content);
  const classMatch = /\bclass\s+([A-Z]\w*)\b/.exec(scrubbed);
  if (!classMatch || /\babstract\s+class\b/.test(scrubbed)) return;
  const className = classMatch[1];
  if (
    /@JsonCreator\b|@Jacksonized\b|@JsonDeserialize\s*\([^)]*builder\s*=/s.test(
      content,
    )
  )
    return;

  const escapedClassName = className.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const constructorRegex = new RegExp(
    `(?:public|protected|private)?\\s*${escapedClassName}\\s*\\(([^)]*)\\)`,
    "g",
  );
  let constructor;
  let hasNoArgsConstructor = /@NoArgsConstructor\b/.test(content);
  let hasParameterizedConstructor = false;
  while ((constructor = constructorRegex.exec(scrubbed)) !== null) {
    if (constructor[1].trim()) hasParameterizedConstructor = true;
    else hasNoArgsConstructor = true;
  }

  const hasFinalField =
    /\bprivate\s+final\s+[\w<>,?.\[\]]+\s+\w+\s*(?:=[^;]+)?;/.test(scrubbed);
  const lombokConstructor =
    /@(AllArgsConstructor|RequiredArgsConstructor|Value|Builder)\b/.exec(
      content,
    );
  const dataRequiredConstructor =
    /@Data\b/.test(content) && (hasFinalField || /@NonNull\b/.test(content));
  const removesImplicitNoArgs =
    Boolean(lombokConstructor) ||
    dataRequiredConstructor ||
    hasParameterizedConstructor;
  if (!removesImplicitNoArgs || hasNoArgsConstructor) return;

  const marker = lombokConstructor || classMatch;
  const pos = lineAt(lineOffsets(content), marker.index);
  const inbound =
    /(?:^|\/)dto\/request(?:\/|$)/i.test(relFile) ||
    /Request(?:DTO|Dto|VO)\.java$/.test(fileName);
  output.push(
    issue(
      "B32",
      relFile,
      pos.line,
      pos.col,
      inbound
        ? `${className} 是请求 DTO，但只有有参构造且未发现可反序列化入口；确认实际 Jackson 配置，采用显式 @JsonCreator/@JsonProperty 或 JavaBean 入口，并补真实请求反序列化测试`
        : `${className} 是返回 DTO，未发现反序列化入口；仅用于服务端序列化时无需修改。若 Java 客户端需反序列化，核实消费者 Jackson 配置并补契约测试，不自动增加 setter 或无参构造`,
      {
        severity: inbound ? "error" : "warn",
        evidence: inbound ? "request-model" : "consumer-unverified",
      },
    ),
  );
}

function checkMethodSecurityActivation(contents, output) {
  const protectedControllers = [...contents.entries()].filter(
    ([rel, content]) =>
      rel.endsWith("Controller.java") &&
      /@PreAuthorize\b/.test(stripJava(content)),
  );
  if (protectedControllers.length === 0) return;
  const activated = [...contents].some(([rel, raw]) => {
    if (!rel.endsWith(".java") || /(?:^|\/)src\/test\//.test(rel)) return false;
    const content = stripJava(raw);
    return (
      /@EnableGlobalMethodSecurity\s*\((?=[^)]*\bprePostEnabled\s*=\s*true)[^)]*\)/s.test(
        content,
      ) ||
      /@EnableMethodSecurity\b(?!\s*\([^)]*\bprePostEnabled\s*=\s*false)/.test(
        content,
      )
    );
  });
  if (activated) return;
  const [rel] = protectedControllers[0];
  output.push(
    issue(
      "B24",
      rel,
      1,
      1,
      "检测到 @PreAuthorize，但项目源码未证明方法级授权已启用；Spring Boot 2 必须配置 @EnableGlobalMethodSecurity(prePostEnabled = true)",
    ),
  );
}

function checkMapperDiscoverability(contents, output) {
  const javaTypes = new Map();
  const mapperScans = [];
  const xmlNamespaces = new Map();

  for (const [rel, content] of contents) {
    if (rel.endsWith(".java")) {
      const packageName = (content.match(
        /^\s*package\s+([a-zA-Z_][\w.]*)\s*;/m,
      ) || [])[1];
      const typeName = (content.match(
        /\b(?:class|interface|enum)\s+([A-Z]\w*)\b/,
      ) || [])[1];
      if (packageName && typeName)
        javaTypes.set(`${packageName}.${typeName}`, {
          rel,
          content,
          packageName,
          typeName,
        });

      const scanRegex = /@MapperScan\s*\(([\s\S]*?)\)/g;
      let scanMatch;
      while ((scanMatch = scanRegex.exec(content)) !== null) {
        const packages = [
          ...scanMatch[1].matchAll(/["']([a-zA-Z_][\w.*]*)["']/g),
        ].map((match) => match[1]);
        const pos = lineAt(lineOffsets(content), scanMatch.index);
        for (const packageValue of packages.filter((value) =>
          value.includes("*"),
        )) {
          output.push(
            issue(
              "B26",
              rel,
              pos.line,
              pos.col,
              `MapperScan basePackages 必须是 Java 包前缀，禁止 Ant 通配符 ${packageValue}`,
            ),
          );
        }
        mapperScans.push({
          packages: packages.filter((value) => !value.includes("*")),
          annotationRestricted:
            /\bannotationClass\s*=\s*(?:org\.apache\.ibatis\.annotations\.)?Mapper\s*\.class/.test(
              scanMatch[1],
            ),
        });
      }
    } else if (
      rel.endsWith(".xml") &&
      /(?:^|\/)mapper(?:\/|$)|Mapper\.xml$/i.test(rel)
    ) {
      const namespaceMatch = content.match(
        /<mapper\b[^>]*\bnamespace\s*=\s*["']([^"']+)["']/i,
      );
      if (!namespaceMatch) continue;
      const pos = lineAt(lineOffsets(content), namespaceMatch.index);
      if (xmlNamespaces.has(namespaceMatch[1])) {
        output.push(
          issue(
            "B26",
            rel,
            pos.line,
            pos.col,
            `Mapper XML namespace 重复：${namespaceMatch[1]}`,
          ),
        );
      } else {
        xmlNamespaces.set(namespaceMatch[1], {
          rel,
          line: pos.line,
          col: pos.col,
        });
      }
    }
  }

  for (const [namespace, xml] of xmlNamespaces) {
    if (!javaTypes.has(namespace)) {
      output.push(
        issue(
          "B26",
          xml.rel,
          xml.line,
          xml.col,
          `Mapper XML namespace ${namespace} 找不到同名 Java Mapper 接口`,
        ),
      );
    }
  }

  for (const [fqn, info] of javaTypes) {
    if (!info.rel.endsWith("Mapper.java")) continue;
    const declaration = info.content.match(
      /\binterface\s+\w+\s*(<[\s\S]*?>)?\s*(?:extends\s+([^{]+))?\{/,
    );
    if (!declaration) continue;
    const matchingXml = xmlNamespaces.has(fqn);
    const mapperInheritance = /(?:BaseMapper|\w+Mapper)\s*</.test(
      declaration[2] || "",
    );
    if (!matchingXml && !mapperInheritance) continue;

    const hasMapperAnnotation = /@Mapper\b/.test(info.content);
    const isGenericContract = Boolean(declaration[1]);
    const declarationIndex = info.content.indexOf(declaration[0]);
    const pos = lineAt(
      lineOffsets(info.content),
      Math.max(0, declarationIndex),
    );
    if (isGenericContract && hasMapperAnnotation) {
      output.push(
        issue(
          "B26",
          info.rel,
          pos.line,
          pos.col,
          `泛型 Mapper 契约 ${info.typeName} 禁止标注 @Mapper，否则 Spring/MyBatis 会尝试实例化未绑定的泛型接口`,
        ),
      );
      continue;
    }
    if (isGenericContract || hasMapperAnnotation) continue;

    const coveredByUnrestrictedScan = mapperScans.some(
      (scan) =>
        !scan.annotationRestricted &&
        scan.packages.some(
          (basePackage) =>
            info.packageName === basePackage ||
            info.packageName.startsWith(`${basePackage}.`),
        ),
    );
    if (!coveredByUnrestrictedScan) {
      output.push(
        issue(
          "B26",
          info.rel,
          pos.line,
          pos.col,
          `具体 Mapper ${info.typeName} 未标注 @Mapper，且不存在覆盖其包的非注解限制 @MapperScan`,
        ),
      );
    }
  }
}

function mapperLocationRegex(pattern) {
  const normalized = String(pattern || "")
    .trim()
    .replace(/^classpath\*?:/i, "")
    .replace(/^\/+/, "")
    .replace(/\\/g, "/");
  if (!normalized || normalized.includes("${")) return null;
  let source = "^";
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index];
    if (char === "*" && normalized[index + 1] === "*") {
      if (normalized[index + 2] === "/") {
        source += "(?:.*/)?";
        index += 2;
      } else {
        source += ".*";
        index += 1;
      }
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`${source}$`, "i");
}

function checkMapperResourceLocations(contents, output) {
  const configured = [];
  for (const [rel, content] of contents) {
    if (!/\.(?:ya?ml|properties)$/i.test(rel)) continue;
    const regex = /(?:^|\s)mapper-locations\s*[:=]\s*([^\r\n#]+)/gim;
    let match;
    while ((match = regex.exec(content)) !== null) {
      for (const raw of match[1].split(",")) {
        const value = raw.trim().replace(/^['"]|['"]$/g, "");
        const matcher = mapperLocationRegex(value);
        if (matcher)
          configured.push({ matcher, rel, value, index: match.index });
      }
    }
  }
  if (configured.length === 0) return;
  for (const [rel] of contents) {
    if (
      !rel.endsWith(".xml") ||
      !/(?:^|\/)mapper(?:\/|$)|Mapper\.xml$/i.test(rel)
    )
      continue;
    const resourcePath = rel.replace(/^.*?src\/main\/resources\//, "");
    if (configured.some((item) => item.matcher.test(resourcePath))) continue;
    const first = configured[0];
    const configContent = contents.get(first.rel) || "";
    const pos = lineAt(lineOffsets(configContent), first.index);
    output.push(
      issue(
        "B26",
        first.rel,
        pos.line,
        pos.col,
        `mapper-locations=${configured.map((item) => item.value).join(",")} 无法装载 ${resourcePath}；须覆盖实际资源目录并在启动期校验 statement`,
      ),
    );
  }
}

function checkSaveBatchOversized(content, relFile, output) {
  const offsets = lineOffsets(content);
  const scrubbed = stripJava(content);
  const regex = /\.saveBatch\s*\(\s*[^,)]+\s*,\s*(\d{2,})\s*\)/g;
  let match;
  while ((match = regex.exec(scrubbed)) !== null) {
    const size = Number(match[1]);
    if (size > 1000) {
      const pos = lineAt(offsets, match.index);
      output.push(
        issue(
          "B19",
          relFile,
          pos.line,
          pos.col,
          `saveBatch 显式批量大小 ${size} 超过 1000 基线；大表批量须按主键游标分批 + 限速`,
        ),
      );
    }
  }
}

function checkTransactionalWithMqOrHttp(content, relFile, output, index) {
  for (const method of index.check(relFile)) {
    if (method.hits.length)
      output.push(
        issue(
          "B20",
          relFile,
          method.line,
          1,
          `事务入口 ${method.name}() 同步调用外部 Transport：${method.hits.join(" / ")}；${method.suspendedHits?.length ? "NOT_SUPPORTED 仅挂起，调用方外层事务尚未结束；" : ""}将外部调用移到本地事务开始前或确认提交后，按业务契约明确失败语义；不默认引入 Outbox`,
        ),
      );
    if (method.limited)
      output.push(
        issue(
          "B20",
          relFile,
          method.line,
          1,
          `事务入口 ${method.name}() 的静态调用链超过深度/节点预算，外部副作用尚未验证`,
          { severity: "warn" },
        ),
      );
  }
}

function checkHttpNoTimeout(content, relFile, output) {
  const offsets = lineOffsets(content);
  const scrubbed = stripJava(content);
  const httpUtilRegex =
    /(HttpUtil\.(?:createGet|createPost|create[A-Z]\w*))\s*\([^)]*\)/g;
  let m;
  while ((m = httpUtilRegex.exec(scrubbed)) !== null) {
    const nextExecute = scrubbed.indexOf(".execute(", m.index);
    if (nextExecute < 0 || nextExecute - m.index > 600) continue;
    const chain = scrubbed.slice(m.index, nextExecute);
    if (!/\.timeout\s*\(/.test(chain)) {
      const pos = lineAt(offsets, m.index);
      output.push(
        issue(
          "B21",
          relFile,
          pos.line,
          pos.col,
          `HttpUtil 裸调用无超时：默认无限等待，下游慢拖垮线程池；加 .timeout(N) 或用 Feign + 熔断`,
        ),
      );
    }
  }
  const restTemplateRegex =
    /(\brestTemplate|RestTemplate)\s*\.\s*(?:getForObject|postForObject|exchange|execute)\s*\(/g;
  while ((m = restTemplateRegex.exec(scrubbed)) !== null) {
    const pos = lineAt(offsets, m.index);
    output.push(
      issue(
        "B21",
        relFile,
        pos.line,
        pos.col,
        `RestTemplate 裸调用：未配置超时可能导致线程耗尽；确认 ClientHttpRequestFactory 配置了 connectTimeout/readTimeout`,
      ),
    );
  }
}

const SWAGGER2_IMPORT_REGEX = /import\s+io\.swagger\.annotations\./g;
const SWAGGER3_IMPORT_REGEX = /import\s+io\.swagger\.v3\.oas\.annotations\./;
const SWAGGER2_USAGE_REGEX =
  /@(?:Api|ApiOperation|ApiImplicitParams|ApiImplicitParam|ApiModel|ApiModelProperty|ApiIgnore)\b/g;

function checkSwaggerMixed(content, relFile, output) {
  if (!/\.java$/.test(relFile) && !/Controller\.java$/.test(relFile)) return;
  const offsets = lineOffsets(content);
  const hasSwagger2 =
    SWAGGER2_USAGE_REGEX.test(content) || SWAGGER2_IMPORT_REGEX.test(content);
  SWAGGER2_USAGE_REGEX.lastIndex = 0;
  SWAGGER2_IMPORT_REGEX.lastIndex = 0;
  const hasSwagger3 =
    SWAGGER3_IMPORT_REGEX.test(content) ||
    /@(?:Tag|Operation|Parameter|Parameters|Schema)\b/.test(content);
  if (hasSwagger2 && hasSwagger3) {
    const m = content.match(/class\s+\w+/);
    const pos = m ? lineAt(offsets, m.index) : { line: 1, col: 1 };
    output.push(
      issue(
        "B22",
        relFile,
        pos.line,
        pos.col,
        "同类同时混用 Swagger 2（@Api/@ApiOperation/@ApiModel）与 OpenAPI 3（@Tag/@Operation/@Schema）：文档冗余、Knife4j/Apifox 解析歧义；统一用 OpenAPI 3",
        { severity: "error" },
      ),
    );
    return;
  }
  if (hasSwagger2 && /Controller\.java$/.test(relFile)) {
    const m = content.match(/class\s+\w*Controller\b/);
    if (m) {
      const pos = lineAt(offsets, m.index);
      output.push(
        issue(
          "B22",
          relFile,
          pos.line,
          pos.col,
          "Controller 使用 Swagger 2 注解（io.swagger.annotations）：新代码用 OpenAPI 3（io.swagger.v3.oas.annotations）",
        ),
      );
    }
  }
}

function checkServiceDependencies(content, relFile, output) {
  if (!/class\s+\w*(?:ServiceImpl|Service)\b/.test(content)) return;
  const offsets = lineOffsets(content);
  const fieldRegex =
    /^\s*(?:private|protected)\s+(?:final\s+)?\w+(?:<[^>]*>)?\s+(\w+)\s*;/gm;
  const fields = [];
  let m;
  while ((m = fieldRegex.exec(content)) !== null) {
    if (["serialVersionUID"].includes(m[1])) continue;
    fields.push(m[1]);
  }
  const injectedAnnotations = (
    content.match(/@(?:[\w.]*\.)?(?:Resource|Autowired|Inject)\b/g) || []
  ).length;
  const requiredArgsConstructor = /@RequiredArgsConstructor/.test(content);
  const hasInjectionEvidence =
    injectedAnnotations > 0 || requiredArgsConstructor;
  if (fields.length > 10 && hasInjectionEvidence) {
    const classMatch = content.match(/class\s+(\w+)/);
    const className = classMatch ? classMatch[1] : "Service";
    const pos = classMatch
      ? lineAt(offsets, classMatch.index)
      : { line: 1, col: 1 };
    output.push(
      issue(
        "B23",
        relFile,
        pos.line,
        pos.col,
        `${className} 注入依赖 ${fields.length} 个（>10）：职责过载信号，建议按子域拆分（如 OrderQueryService/OrderWriteService/OrderSyncService）`,
      ),
    );
  }
}

function checkMapperXml(content, relFile, output) {
  const executable = stripXmlComments(content);
  const offsets = lineOffsets(executable);
  let match;
  const star = /\bSELECT\s+(?:DISTINCT\s+)?(?:[A-Za-z_][\w]*\.)?\*/gi;
  while ((match = star.exec(executable)) !== null) {
    const position = lineAt(offsets, match.index);
    output.push(
      issue(
        "B3",
        relFile,
        position.line,
        position.col,
        "Mapper XML 的可执行 SQL 使用 SELECT 星号，必须显式列出字段",
      ),
    );
  }
  const substitution = /\$\{[^}]+\}/g;
  while ((match = substitution.exec(executable)) !== null) {
    const position = lineAt(offsets, match.index);
    output.push(
      issue(
        "B4",
        relFile,
        position.line,
        position.col,
        `Mapper XML 使用文本替换 ${match[0]}；默认基线不允许任何 \${} SQL 片段`,
      ),
    );
  }
  const selects = /<select\b[^>]*>([\s\S]*?)<\/select>/gi;
  while ((match = selects.exec(executable)) !== null) {
    const query = match[1].replace(
      /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'/g,
      " ",
    );
    const field = query.match(/\b(?:COMPANY_ID|TENANT_ID)\b/i)?.[0];
    if (!field || /\b(?:COMPANY_ID|TENANT_ID)\b\s*(?:=|IN\b)/i.test(query))
      continue;
    const position = lineAt(offsets, match.index);
    output.push(
      issue(
        "B7",
        relFile,
        position.line,
        position.col,
        "查询引用 " +
          field +
          "，未见该字段的显式筛选条件，请核实数据范围和拦截器配置。",
      ),
    );
  }
}

function checkUpdateDeleteWithoutWhere(content, relFile, output) {
  const executable = stripXmlComments(content);
  const offsets = lineOffsets(executable);
  for (const match of executable.matchAll(
    /<(update|delete)\b[^>]*>([\s\S]*?)<\/\1>/gi,
  )) {
    checkSqlWrite(match[2], relFile, lineAt(offsets, match.index), output);
  }
}

function checkService(content, relFile, output, transactions) {
  if (!/class\s+\w*(?:ServiceImpl|Service)\b/.test(content)) return;
  const scrubbed = stripJava(content);
  const scrubbedLines = scrubbed.split(/\r?\n/);
  scrubbedLines.forEach((line, index) => {
    const match = line.match(/throw\s+new\s+(RuntimeException|Exception)\s*\(/);
    if (match)
      output.push(
        issue(
          "B8",
          relFile,
          index + 1,
          match.index + 1,
          `业务层不得抛裸 ${match[1]}，应使用项目约定的业务异常`,
        ),
      );
  });
  const classIndex = scrubbed.search(/class\s+\w*(?:ServiceImpl|Service)\b/);
  const classTransactional =
    classIndex >= 0 && /@Transactional\b/.test(scrubbed.slice(0, classIndex));
  for (const method of methodDeclarations(content)) {
    if (method.visibility !== "public") continue;
    const write =
      /^(save|insert|add|create|update|delete|remove|batch|submit|approve|reject|enable|disable|import|sync|release|close|cancel|withdraw|convert|changeStatus|publish|archive|restore|print|send|reset|assign|transfer|lock|unlock|audit|verify)/i.test(
        method.name,
      );
    if (
      write &&
      !classTransactional &&
      !/@Transactional\b/.test(method.annotations) &&
      !(
        transactions &&
        transactions.hasTransactionalDelegate(relFile, method.name)
      )
    ) {
      const effects =
        transactions && transactions.inspectMethod(relFile, method.name);
      const manualReason =
        effects &&
        (effects.hits.length || effects.limited || effects.unresolved.length)
          ? "此方法涉及外部投递或调用链未解析，须人工划分本地写/意图与外部发送，不能机械补事务"
          : null;
      output.push(
        issue(
          "B5",
          relFile,
          method.startLine,
          1,
          manualReason
            ? `写入口 ${method.name}() 的事务划分尚未证明：${manualReason}`
            : `写用例 ${method.name}() 缺 @Transactional(rollbackFor = Exception.class)`,
          manualReason ? { manualReason } : {},
        ),
      );
    }
  }
}

function checkDesign(content, relFile, output, thresholds) {
  const lines = content.split(/\r?\n/);
  const type = content.match(/\b(class|interface|enum)\s+(\w+)/);
  if (type && lines.length > thresholds.classLines) {
    output.push(
      issue(
        "B9",
        relFile,
        lineAt(lineOffsets(content), type.index).line,
        1,
        `类型 ${type[2]} 共 ${lines.length} 行，超过 ${thresholds.classLines} 行基线`,
      ),
    );
  }
  for (const method of methodDeclarations(content)) {
    const decisions =
      (method.body.match(/\bif\s*\(/g) || []).length +
      (method.body.match(/\bfor\s*\(/g) || []).length +
      (method.body.match(/\bwhile\s*\(/g) || []).length +
      (method.body.match(/\bcase\b/g) || []).length +
      (method.body.match(/\bcatch\s*\(/g) || []).length +
      (method.body.match(/&&|\|\|/g) || []).length +
      (method.body.match(/\?[^:;]+:/g) || []).length;
    const complexity = 1 + decisions;
    if (complexity > thresholds.cyclomaticComplexity)
      output.push(
        issue(
          "B11",
          relFile,
          method.startLine,
          1,
          `方法 ${method.name}() 圈复杂度约 ${complexity}，超过 ${thresholds.cyclomaticComplexity}`,
        ),
      );
  }
}

function checkMethodJavadoc(content, relFile, output) {
  const isService = /class\s+\w*(?:ServiceImpl|Service)\b/.test(content);
  const isMapper = /(?:public\s+)?interface\s+\w*Mapper\b/.test(content);
  if (!isService && !isMapper) return;
  const lines = content.split(/\r?\n/);
  let methods = methodDeclarations(content);
  if (isMapper) {
    const scrubbedLines = stripJava(content).split(/\r?\n/);
    methods = [];
    for (let start = 0; start < scrubbedLines.length; start += 1) {
      if (
        !/^\s*[\w<>,?.\[\]]+(?:\s+[\w<>,?.\[\]]+)*\s+\w+\s*\(/.test(
          scrubbedLines[start],
        )
      )
        continue;
      let signature = scrubbedLines[start];
      let end = start;
      while (
        !/;/.test(signature) &&
        end < Math.min(scrubbedLines.length - 1, start + 9)
      ) {
        end += 1;
        signature += ` ${scrubbedLines[end].trim()}`;
      }
      const match = signature.match(
        /^\s*[\w<>,?.\[\]\s]+\s+(\w+)\s*\([^;{}]*\)\s*;/,
      );
      if (match)
        methods.push({
          name: match[1],
          visibility: "public",
          startLine: start + 1,
        });
      start = end;
    }
  }
  for (const method of methods) {
    if (isService && method.visibility !== "public") continue;
    if (
      isService &&
      (/@Override\b/.test(method.annotations) || isPropertyAccessor(method))
    )
      continue;
    if (!hasJavadocSummary(lines, method.startLine))
      output.push(
        issue(
          "B12",
          relFile,
          method.startLine,
          1,
          `${isMapper ? "Mapper 接口" : "Service 业务"}方法 ${method.name}() 缺 Javadoc 正文说明（仅标签不算说明）`,
        ),
      );
  }
}

function checkDirectoryDensity(files, output, thresholds) {
  const counts = new Map();
  for (const file of files.filter((value) => value.endsWith(".java"))) {
    const directory = path.dirname(file);
    counts.set(directory, (counts.get(directory) || 0) + 1);
  }
  for (const [directory, count] of counts) {
    if (count <= thresholds.directoryWarn) continue;
    output.push(
      issue(
        "B6",
        directory,
        1,
        1,
        `单个源码目录含 ${count} 个 Java 文件，超过 ${thresholds.directoryWarn} 个分域建议`,
        {
          severity: count > thresholds.directoryError ? "error" : "warn",
        },
      ),
    );
  }
}

function annotationBlockBefore(content, index) {
  const prefix = content.slice(0, index);
  // 路由字符串中的 {resource} 和注释中的分号不是 Java 声明边界。
  const code = stripJava(prefix);
  let boundary = -1;
  let parentheses = 0;
  for (let offset = 0; offset < code.length; offset += 1) {
    if (code[offset] === "(") parentheses += 1;
    else if (code[offset] === ")") parentheses = Math.max(0, parentheses - 1);
    else if (
      parentheses === 0 &&
      (code[offset] === "}" || code[offset] === ";")
    )
      boundary = offset;
  }
  return prefix.slice(boundary + 1);
}

function checkPageDtoPagination(contents, output) {
  for (const [rel, content] of contents) {
    if (!rel.endsWith("PageDTO.java") || /(?:^|\/)src\/test\//.test(rel))
      continue;
    const sizeField = /private\s+(?:Long|Integer|long|int)\s+size\b/.exec(
      content,
    );
    if (!sizeField) continue;
    const maxMatch =
      /@Max\s*\(\s*(?:value\s*=\s*)?(\d+)[\s\S]{0,600}?private\s+(?:Long|Integer|long|int)\s+size\b/.exec(
        content,
      );
    if (maxMatch && Number(maxMatch[1]) !== pagination.maxSize) {
      const pos = lineAt(lineOffsets(content), maxMatch.index);
      output.push(
        issue(
          "B29",
          rel,
          pos.line,
          pos.col,
          `分页 size 上限为 ${maxMatch[1]}，与分页基线 maxSize=${pagination.maxSize} 不一致`,
        ),
      );
    }
    const currentMatch =
      /private\s+(?:Long|Integer|long|int)\s+current\s*=\s*(\d+)L?\s*;/.exec(
        content,
      );
    if (currentMatch && Number(currentMatch[1]) !== pagination.defaultCurrent) {
      const pos = lineAt(lineOffsets(content), currentMatch.index);
      output.push(
        issue(
          "B29",
          rel,
          pos.line,
          pos.col,
          `分页 current 默认值为 ${currentMatch[1]}，与分页基线 defaultCurrent=${pagination.defaultCurrent} 不一致`,
        ),
      );
    }
    const defaultSizeMatch =
      /DEFAULT_PAGE_SIZE\s*=\s*(\d+)L?\s*;/.exec(content) ||
      /private\s+(?:Long|Integer|long|int)\s+size\s*=\s*(\d+)L?\s*;/.exec(
        content,
      );
    if (
      defaultSizeMatch &&
      Number(defaultSizeMatch[1]) !== pagination.defaultSize
    ) {
      const pos = lineAt(lineOffsets(content), defaultSizeMatch.index);
      output.push(
        issue(
          "B29",
          rel,
          pos.line,
          pos.col,
          `分页 size 默认值为 ${defaultSizeMatch[1]}，与分页基线 defaultSize=${pagination.defaultSize} 不一致`,
        ),
      );
    }
  }
}

// These checks are safe to run on a single staged Java file. The same
// functions are used in full scans, so findings do not depend on the caller.
const local = {
  B10(content, rel, output) {
    for (const method of methodDeclarations(content)) {
      const length = method.endLine - method.startLine + 1;
      if (length > DEFAULT_THRESHOLDS.methodLines)
        output.push(
          issue(
            "B10",
            rel,
            method.startLine,
            1,
            "方法 " +
              method.name +
              "() 共 " +
              length +
              " 行，超过 " +
              DEFAULT_THRESHOLDS.methodLines +
              " 行硬上限",
          ),
        );
    }
  },
  B13: checkRedisNoTtl,
  B15: checkRedisDangerousCommands,
  B19: checkSaveBatchOversized,
  B25: checkSensitiveToString,
  B34(content, rel, output) {
    const offsets = lineOffsets(content);
    for (const risk of springConstructorRisks(content)) {
      const pos = lineAt(offsets, risk.index);
      output.push(issue("B34", rel, pos.line, pos.col, risk.message));
    }
  },
};

function checkLocal(content, rel, output) {
  for (const check of Object.values(local)) check(content, rel, output);
}

function checkJavaFile(content, rel, output, transactions) {
  checkLocal(content, rel, output);
  if (rel.endsWith("Controller.java")) checkController(content, rel, output);
  if (/(?:ServiceImpl|Service)\.java$/.test(rel))
    checkService(content, rel, output, transactions);
  checkRedisSelfLock(content, rel, output);
  checkRedisJdkSerializer(content, rel, output);
  for (const risk of discardedMapperUpdates(transactions, rel)) {
    const pos = lineAt(lineOffsets(content), risk.index);
    output.push(
      issue("B18", rel, pos.line, pos.col, risk.message, {
        severity: "warn",
        evidence: "discarded-mapper-update",
      }),
    );
  }
  checkJavaSqlWriteSafety(content, rel, output);
  checkWrapperWriteSafety(content, rel, output);
  checkTransactionalWithMqOrHttp(content, rel, output, transactions);
  checkHttpNoTimeout(content, rel, output);
  checkSwaggerMixed(content, rel, output);
  checkServiceDependencies(content, rel, output);
  checkJavaTenantAccess(content, rel, output);
  checkJacksonTransportDto(content, rel, output);
  checkDesign(content, rel, output, DEFAULT_THRESHOLDS);
  checkMethodJavadoc(content, rel, output);
}

function checkMapper(content, rel, output, diagnostics, policy) {
  const {
    statements,
    diagnostic,
    renderRisks = [],
  } = parseMapperStatements(content);
  if (diagnostic) {
    diagnostics.push({ ...diagnostic, file: rel, rule: "B26" });
    return;
  }
  for (const { statementId, line, reason, count } of renderRisks) {
    const advice =
      reason === "invalid-parameter-braces"
        ? "发现 " +
          count +
          " 处双花括号绑定。请将 #{{字段}} 改为 #{字段}，再用 MyBatis 核对实际参数映射。"
        : "可选参数为空时 SQL 括号不配对。请核对 if 标签边界，分别用稀疏和完整参数渲染 MyBatis SQL。";
    output.push(
      issue(
        "B26",
        rel,
        line,
        1,
        "Mapper XML " + (statementId || "语句") + " " + advice,
        { reason },
      ),
    );
  }
  for (const risk of duplicateMapperColumns(statements)) {
    const kind =
      risk.reason === "duplicate-insert-column"
        ? "INSERT 目标列"
        : "SELECT 投影别名";
    output.push(
      issue(
        "B26",
        rel,
        risk.line,
        1,
        "Mapper XML " +
          (risk.statementId || "语句") +
          " 的" +
          kind +
          " " +
          risk.name +
          " 重复",
        { reason: risk.reason },
      ),
    );
  }
  const offsets = lineOffsets(content);
  for (const risk of cursorQueryRisks(content)) {
    const pos = lineAt(offsets, risk.index);
    output.push(issue("B33", rel, pos.line, pos.col, risk.message));
  }
  for (const risk of policyRisks(statements, policy)) {
    if (risk.rule === "JAVA_INPUT") diagnostics.push({ ...risk, file: rel });
    else
      output.push(
        issue(risk.rule, rel, risk.line, 1, risk.message, {
          severity: "error",
          policyStatus: "confirmed",
        }),
      );
  }
  checkMapperXml(content, rel, output);
  checkUpdateDeleteWithoutWhere(content, rel, output);
}

function checkProject(contents, issues) {
  checkMethodSecurityActivation(contents, issues);
  checkMapperDiscoverability(contents, issues);
  checkMapperResourceLocations(contents, issues);
  checkPageDtoPagination(contents, issues);
  checkDirectoryDensity([...contents.keys()], issues, DEFAULT_THRESHOLDS);
  return collectControllerEndpoints(contents, issues);
}

module.exports = {
  checkLocal,
  localRules: Object.keys(local),
  checkJavaFile,
  checkMapper,
  checkProject,
  issue,
  policy: { thresholds: DEFAULT_THRESHOLDS, pagination },
};
