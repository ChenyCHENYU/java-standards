"use strict";

const { SaxesParser } = require("../vendor/saxes/saxes.js");

const STATEMENTS = new Set(["select", "insert", "update", "delete"]);
const DYNAMIC = "\u0000";
const MAX_EXPANDED_SQL = 2 * 1024 * 1024;
const MAX_EXPANDED_PARTS = 50000;
const SQL_TOKEN =
  /--[^\r\n]*|\/\*[\s\S]*?\*\/|(?<literal>'(?:''|\\[\s\S]|[^'\\])*')|(?<quoted>`(?:``|[^`])*`|"(?:""|[^"])*"|\[[A-Za-z_][\w$]*\])|(?<parameter>[#$]\{[^}\r\n]*\})|(?<word>[A-Za-z_][\w$]*)|(?<number>\d+)|\S/g;

function tokensOf(sql) {
  const tokens = [];
  for (const match of sql.matchAll(SQL_TOKEN)) {
    const value = match[0];
    if (value.startsWith("--") || value.startsWith("/*")) continue;
    const { literal, quoted, parameter, word, number } = match.groups;
    const text = quoted ? quoted.slice(1, -1) : value;
    const key = word?.toLowerCase();
    const identifier =
      key ??
      (quoted && /^[a-z_][\w$]*$/i.test(text) ? text.toLowerCase() : null);
    tokens.push({
      text,
      key,
      identifier,
      quoted: Boolean(quoted),
      literal: Boolean(literal),
      number: Boolean(number),
      bind: parameter?.startsWith("#{"),
      index: match.index,
      symbol: word || quoted || literal || parameter || number ? null : value,
    });
  }
  return tokens;
}

function identifierAt(tokens, first) {
  if (!tokens[first]?.identifier) return null;
  const parts = [tokens[first].identifier];
  let next = first + 1;
  while (tokens[next]?.symbol === "." && tokens[next + 1]?.identifier) {
    parts.push(tokens[next + 1].identifier);
    next += 2;
  }
  return { name: parts.join("."), last: parts.at(-1), next };
}

// SQL pieces are only split at the current parenthesis level. Nested queries,
// parameters and quoted text do not contribute delimiters or outer aliases.
function splitAtTopLevel(tokens, delimiter) {
  const parts = [];
  let start = 0;
  let depth = 0;
  for (const [index, token] of tokens.entries()) {
    if (token.symbol === "(") depth += 1;
    if (token.symbol === ")") depth -= 1;
    if (depth < 0) return [];
    if (depth === 0 && token.symbol === delimiter) {
      parts.push(tokens.slice(start, index));
      start = index + 1;
    }
  }
  if (depth !== 0) return [];
  parts.push(tokens.slice(start));
  return parts;
}

function topLevelWord(tokens, words, start) {
  let depth = 0;
  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.symbol === "(") depth += 1;
    if (token.symbol === ")") depth -= 1;
    if (depth < 0) return -1;
    if (depth === 0 && words.includes(token.key)) return index;
  }
  return -1;
}

function insertShape(tokens) {
  if (tokens[0]?.key !== "insert" || tokens[1]?.key !== "into") return null;
  const table = identifierAt(tokens, 2);
  if (!table || tokens[table.next]?.symbol !== "(") return null;
  // Explicit column names have no expressions or dynamic tags; a closing
  // parenthesis is conclusive only if every entry is a single identifier.
  const end = tokens.findIndex(
    (token, index) => index > table.next && token.symbol === ")",
  );
  if (end < 0) return null;
  const columns = splitAtTopLevel(tokens.slice(table.next + 1, end), ",");
  if (
    !columns.length ||
    columns.some((part) => part.length !== 1 || !part[0].identifier)
  )
    return null;
  return { table: table.name, columns: columns.map((part) => part[0]) };
}

function selectShape(tokens) {
  if (tokens[0]?.key !== "select") return null;
  const from = topLevelWord(tokens, ["from"], 1);
  if (from < 0) return null;
  const first =
    tokens[1]?.key === "distinct" || tokens[1]?.key === "all" ? 2 : 1;
  const projection = tokens.slice(first, from);
  if (projection.some((token) => token.symbol === DYNAMIC)) return null;
  return { from, parts: splitAtTopLevel(projection, ",") };
}

// MyBatis closes a bind at the first "}". An extra pair around an ordinary
// property path breaks the binding even in an otherwise valid XML document.
function trackInvalidBindings(part, text, line) {
  let skipUntil = 0;
  for (const token of tokensOf(text)) {
    if (token.index < skipUntil) continue;
    if (token.symbol === "#" && /\s/.test(text[token.index + 1])) {
      skipUntil = text.indexOf("\n", token.index);
      if (skipUntil === -1) return;
      continue;
    }
    if (
      !token.bind ||
      text[token.index - 1] === "\\" ||
      text[token.index + token.text.length] !== "}"
    )
      continue;
    if (
      !/^#\{\{\s*[a-zA-Z_$][\w$]*(?:\.[\w$]+)*(?:\s*,[^{}]*)?\s*\}$/.test(
        token.text,
      )
    )
      continue;
    part.bindingLine ??=
      line + (text.slice(0, token.index).match(/\n/g)?.length ?? 0);
    part.bindingCount = (part.bindingCount || 0) + 1;
  }
}

function checkRendering(statementId, segments, tokens, findings) {
  let count = 0;
  let first;
  let optional = 0;
  let unknown = false;
  for (const part of segments) {
    if (part.bindingCount) {
      first ??= part.bindingLine;
      count += part.bindingCount;
    }
    if (part.optional) optional += 1;
    else if (part.text.includes(DYNAMIC) || part.text.includes("${"))
      unknown = true;
  }
  if (count)
    findings.push({
      statementId,
      line: first,
      reason: "invalid-parameter-braces",
      count,
    });
  // Only simulate omitting simple non-null guards. Never assume that every
  // if/else path, trim, foreach, raw substitution or external fragment is empty.
  if (!optional || unknown) return;
  let depth = 0;
  let open;
  let unmatched;
  for (const token of tokens) {
    if (token.symbol === "#") return;
    if (token.symbol === DYNAMIC) optional -= 1;
    if (token.symbol === "(") {
      if (depth === 0) open = token;
      depth += 1;
    } else if (token.symbol === ")") {
      depth -= 1;
      if (depth < 0) unmatched ??= token;
    }
  }
  const broken = unmatched || (depth > 0 && open);
  if (broken && optional === 0)
    findings.push({
      statementId,
      line: broken.line,
      reason: "unbalanced-sparse-sql",
    });
}

function parseMapperStatements(source) {
  const parser = new SaxesParser();
  const fragments = new Map();
  const statements = [];
  const stack = [];
  let namespace;
  let current;
  parser.on("opentag", (tag) => {
    stack.push(tag.name);
    if (stack.length === 1 && tag.name === "mapper")
      namespace = tag.attributes.namespace ?? "";
    if (namespace === undefined) return;
    if (
      stack.length === 2 &&
      (STATEMENTS.has(tag.name) || tag.name === "sql")
    ) {
      current = {
        tag: tag.name,
        id: tag.attributes.id,
        line: parser.line,
        parts: [],
      };
    } else if (current && stack.length === 3) {
      const ref = tag.attributes.refid;
      const part = {
        text: tag.name === "where" ? ` WHERE ${DYNAMIC}` : DYNAMIC,
        line: parser.line,
      };
      const guard =
        tag.name === "if" &&
        /^\s*([a-zA-Z_$][\w$]*(?:\.[\w$]+)*)\s*!=\s*null\s*$/.exec(
          tag.attributes.test,
        );
      if (guard && !["_parameter", "_databaseId"].includes(guard[1]))
        part.optional = true;
      if (tag.name === "include" && tag.isSelfClosing && ref) part.ref = ref;
      current.parts.push(part);
      if (tag.name === "where") part.whereText = [];
    }
  });
  function addText(text) {
    if (current && stack.length === 3 && stack[2] === "where")
      current.parts.at(-1).whereText.push(text);
    if (!current || (stack.length !== 2 && !text.includes("#{{"))) return;
    const line = parser.line - (text.match(/\n/g)?.length ?? 0);
    if (stack.length === 2) current.parts.push({ text, line });
    if (text.includes("#{{"))
      trackInvalidBindings(current.parts.at(-1), text, line);
  }
  parser.on("text", addText);
  parser.on("cdata", addText);
  parser.on("closetag", () => {
    if (current && stack.length === 2) {
      if (current.tag !== "sql") statements.push(current);
      else if (current.id)
        fragments.set(current.id, fragments.has(current.id) ? null : current);
      current = null;
    }
    stack.pop();
  });
  try {
    // The parser reads the input text only. It does not resolve a MyBatis DTD or entities.
    parser.write(source).close();
    if (namespace === undefined) throw new Error("缺少 mapper 根节点");
  } catch {
    return {
      statements: [],
      diagnostic: {
        line: Math.max(1, parser.line),
        col: Math.max(1, parser.column),
        reason: "invalid-mapper-xml",
        message: "Mapper XML 无法完整解析，请检查标签、实体转义和文件结尾",
      },
    };
  }
  const totalBudget = Math.max(MAX_EXPANDED_SQL, source.length * 8);
  let expandedBytes = 0;
  let visitedParts = 0;
  let diagnostic = null;
  function exhaust(line, message) {
    diagnostic = {
      line,
      col: 1,
      reason: "mapper-expansion-incomplete",
      message,
    };
  }
  function expand(parts, result, seen) {
    for (const part of parts) {
      visitedParts += 1;
      if (visitedParts > MAX_EXPANDED_PARTS)
        return exhaust(
          part.line,
          "Mapper SQL 片段数超过检查上限，列映射尚未验证",
        );
      const ref =
        namespace && part.ref?.startsWith(namespace + ".")
          ? part.ref.slice(namespace.length + 1)
          : part.ref;
      const fragment = ref ? fragments.get(ref) : null;
      if (fragment) {
        if (seen.includes(ref) || seen.length >= 8)
          return exhaust(
            part.line,
            "Mapper SQL 片段循环引用或嵌套超过检查上限，列映射尚未验证",
          );
        expand(fragment.parts, result, [...seen, ref]);
        if (diagnostic) return;
        continue;
      }
      const length = part.text.length;
      if (
        result.length + length > MAX_EXPANDED_SQL ||
        expandedBytes + length > totalBudget
      )
        return exhaust(
          part.line,
          "Mapper SQL 片段展开超过文本预算，列映射尚未验证",
        );
      result.segments.push({ ...part, index: result.length });
      result.length += length;
      expandedBytes += length;
    }
  }
  const parsed = [];
  const renderRisks = [];
  for (const statement of statements) {
    const result = { segments: [], length: 0 };
    expand(statement.parts, result, []);
    if (diagnostic) break;
    const sql = result.segments.map((part) => part.text).join("");
    const tokens = tokensOf(sql);
    let segment = 0;
    let lineStart = 0;
    let line = result.segments[0]?.line ?? statement.line;
    for (const token of tokens) {
      while (result.segments[segment + 1]?.index <= token.index) {
        segment += 1;
        lineStart = result.segments[segment].index;
        line = result.segments[segment].line;
      }
      for (; lineStart < token.index; lineStart += 1)
        if (sql[lineStart] === "\n") line += 1;
      token.line = line;
    }
    checkRendering(statement.id, result.segments, tokens, renderRisks);
    // Only unconditional text directly inside <where> can prove a required predicate.
    const scopeTokens = statement.parts.some((p) => p.whereText)
      ? tokensOf(
          result.segments
            .map((p) =>
              p.whereText ? " WHERE " + p.whereText.join(" ") : p.text,
            )
            .join(""),
        )
      : tokens;
    parsed.push({
      scopeTokens,
      tag: statement.tag,
      id: statement.id,
      line: statement.line,
      tokens,
    });
  }
  return { statements: parsed, diagnostic, namespace, renderRisks };
}

function duplicateMapperColumns(statements) {
  const findings = new Map();
  for (const statement of statements) {
    const { tag, tokens } = statement;
    const insert = tag === "insert" ? insertShape(tokens) : null;
    const select = tag === "select" ? selectShape(tokens) : null;
    const reason = insert
      ? "duplicate-insert-column"
      : "duplicate-select-alias";
    const names =
      insert?.columns ??
      select?.parts.flatMap((part) => {
        const alias = topLevelWord(part, ["as"], 0);
        return alias > 0 &&
          alias + 2 === part.length &&
          part[alias + 1].identifier
          ? [part[alias + 1]]
          : [];
      }) ??
      [];
    const seen = new Set();
    for (const name of names) {
      // Without a declared SQL dialect, do not conflate quoted and unquoted
      // names or names that differ only by case inside identifier quotes.
      const identity = name.quoted ? `quoted:${name.text}` : name.identifier;
      if (seen.has(identity)) {
        const line = name.line ?? statement.line;
        const key = `${reason}:${line}:${identity}`;
        if (!findings.has(key))
          findings.set(key, {
            reason,
            line,
            statementId: statement.id,
            name: name.text,
          });
      }
      seen.add(identity);
    }
  }
  return [...findings.values()];
}

module.exports = { parseMapperStatements, duplicateMapperColumns };
