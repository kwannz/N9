/**
 * 职责：按 ES module 解析 workflow 脚本，校验 meta 纯字面量、静态 import 与嵌套 workflow() 禁令。
 * 边界：只做静态分析，不执行脚本；eval/Function 间接 import() 由运行期的模块加载器兜底。
 * 不变量：返回的 body 与源码逐字符等长，仅把 meta 前的 `export ` 替换为空格，行号因此保持不变。
 */
import { parse } from "acorn";
import type {
  ArrayExpression,
  CallExpression,
  ChainExpression,
  Expression,
  ModuleDeclaration,
  Node,
  ObjectExpression,
  Program,
  Property,
  Statement,
  VariableDeclaration,
} from "acorn";
import { MetaValidationError, validateMeta, type WorkflowMeta } from "./meta.ts";

export type PreflightErrorCode = "syntax" | "meta" | "import" | "export" | "nested-workflow";

export interface PreflightErrorOptions {
  readonly filename: string;
  readonly line?: number;
  readonly column?: number;
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- 本包不进入 Effect 失败通道，错误由 runtime 显式转换。
export class PreflightError extends Error {
  readonly code: PreflightErrorCode;
  readonly filename: string;
  readonly line: number | undefined;
  readonly column: number | undefined;

  constructor(code: PreflightErrorCode, message: string, options: PreflightErrorOptions) {
    const position =
      options.line === undefined
        ? options.filename
        : `${options.filename}:${options.line}${options.column === undefined ? "" : `:${options.column}`}`;
    super(`${position}: ${message}`);
    this.name = "PreflightError";
    this.code = code;
    this.filename = options.filename;
    this.line = options.line;
    this.column = options.column;
  }
}

export interface PreflightOptions {
  readonly filename?: string;
  /** 0 表示顶层脚本；嵌套脚本为 1，此时任何 workflow() 调用都被拒绝。 */
  readonly nestingDepth?: number;
}

export interface PreflightResult {
  readonly meta: WorkflowMeta;
  readonly body: string;
  readonly filename: string;
  readonly metaStart: number;
  readonly metaEnd: number;
}

function positionOf(node: Node): { line?: number; column?: number } {
  if (node.loc === undefined || node.loc === null) return {};
  return { line: node.loc.start.line, column: node.loc.start.column + 1 };
}

function fail(
  code: PreflightErrorCode,
  message: string,
  node: Node,
  filename: string,
): PreflightError {
  return new PreflightError(code, message, { filename, ...positionOf(node) });
}

function isExpressionNode(value: unknown): value is Expression {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { type?: unknown }).type === "string" &&
    typeof (value as { start?: unknown }).start === "number"
  );
}

function literalValue(node: Expression, filename: string): unknown {
  switch (node.type) {
    case "ParenthesizedExpression":
      return literalValue(node.expression, filename);
    case "Literal": {
      if (node.regex !== undefined || typeof node.value === "bigint") {
        throw fail(
          "meta",
          "meta values must be JSON literals; regular expressions and bigints are not allowed",
          node,
          filename,
        );
      }
      if (typeof node.value === "number" && !Number.isFinite(node.value)) {
        throw fail("meta", "meta numbers must be finite", node, filename);
      }
      return node.value;
    }
    case "UnaryExpression": {
      if (
        node.operator !== "-" ||
        node.argument.type !== "Literal" ||
        typeof node.argument.value !== "number"
      ) {
        throw fail("meta", "only negative number literals are allowed in meta", node, filename);
      }
      return -node.argument.value;
    }
    case "ArrayExpression": {
      const array = node as ArrayExpression;
      return array.elements.map((element) => {
        if (element === null)
          throw fail("meta", "meta arrays cannot contain holes", node, filename);
        if (element.type === "SpreadElement") {
          throw fail(
            "meta",
            "spread is not allowed in meta; list the values literally",
            element,
            filename,
          );
        }
        return literalValue(element, filename);
      });
    }
    case "ObjectExpression":
      return objectLiteralValue(node as ObjectExpression, filename);
    case "TemplateLiteral":
      throw fail(
        "meta",
        "template literals are not allowed in meta; use a plain string literal",
        node,
        filename,
      );
    default:
      throw fail(
        "meta",
        `meta values must be literals; found ${node.type}; variables, calls and spreads are not allowed`,
        node,
        filename,
      );
  }
}

function objectLiteralValue(node: ObjectExpression, filename: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const property of node.properties) {
    if (property.type !== "Property") {
      throw fail(
        "meta",
        "spread is not allowed in meta; write every key literally",
        property,
        filename,
      );
    }
    const entry = property as Property;
    if (entry.kind !== "init" || entry.method || entry.computed || entry.shorthand) {
      throw fail("meta", "meta objects may only contain plain key: value pairs", entry, filename);
    }
    let key: string;
    if (entry.key.type === "Identifier") key = entry.key.name;
    else if (
      entry.key.type === "Literal" &&
      (typeof entry.key.value === "string" || typeof entry.key.value === "number")
    ) {
      key = String(entry.key.value);
    } else {
      throw fail(
        "meta",
        "meta object keys must be identifiers or string literals",
        entry.key,
        filename,
      );
    }
    result[key] = literalValue(entry.value, filename);
  }
  return result;
}

function walk(node: Node, visit: (node: Node) => void): void {
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === "loc" || key === "range" || key === "start" || key === "end") continue;
    const value = (node as unknown as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      for (const child of value) {
        if (isExpressionNode(child)) walk(child, visit);
      }
    } else if (isExpressionNode(value)) {
      walk(value, visit);
    }
  }
}

function workflowCallCallee(node: Node): CallExpression | undefined {
  if (node.type !== "CallExpression") return undefined;
  const call = node as CallExpression;
  let callee = call.callee;
  if (callee.type === "ChainExpression") callee = (callee as ChainExpression).expression;
  if (callee.type === "Identifier" && callee.name === "workflow") return call;
  return undefined;
}

function firstStatementMeta(
  statement: Statement | ModuleDeclaration,
  source: string,
  filename: string,
): { declaration: VariableDeclaration; metaStart: number; metaEnd: number } {
  if (statement.type === "VariableDeclaration") {
    return { declaration: statement, metaStart: statement.start, metaEnd: statement.end };
  }
  if (statement.type === "ExportNamedDeclaration") {
    if (statement.source !== undefined && statement.source !== null) {
      throw fail("import", "re-exports are not allowed in workflow scripts", statement, filename);
    }
    if (statement.declaration === undefined || statement.declaration === null) {
      throw fail(
        "export",
        "the first statement must be `export const meta = { ... }`",
        statement,
        filename,
      );
    }
    if (statement.declaration.type !== "VariableDeclaration") {
      throw fail("meta", "the first statement must declare meta", statement, filename);
    }
    return {
      declaration: statement.declaration,
      metaStart: statement.start,
      metaEnd: statement.end,
    };
  }
  throw fail(
    "meta",
    "the first statement must be `export const meta = { ... }`",
    statement,
    filename,
  );
}

export function preflight(source: string, options: PreflightOptions = {}): PreflightResult {
  const filename = options.filename ?? "script.js";
  const nestingDepth = options.nestingDepth ?? 0;
  let program: Program;
  try {
    program = parse(source, {
      ecmaVersion: "latest",
      sourceType: "module",
      allowReturnOutsideFunction: true,
      preserveParens: true,
      locations: true,
    });
  } catch (error) {
    if (error instanceof SyntaxError) {
      const loc = (error as SyntaxError & { loc?: { line: number; column: number } }).loc;
      throw new PreflightError("syntax", error.message.replace(/\s*\(\d+:\d+\)$/, ""), {
        filename,
        ...(loc === undefined ? {} : { line: loc.line, column: loc.column + 1 }),
      });
    }
    throw error;
  }
  const first = program.body[0];
  if (first === undefined)
    throw new PreflightError("meta", "the script must start with `export const meta = { ... }`", {
      filename,
    });

  const { declaration, metaStart, metaEnd } = firstStatementMeta(first, source, filename);
  if (declaration.kind !== "const") {
    throw fail("meta", "meta must be declared with const", declaration, filename);
  }
  if (declaration.declarations.length !== 1) {
    throw fail("meta", "meta must be the only declarator in its statement", declaration, filename);
  }
  const declarator = declaration.declarations[0];
  if (
    declarator === undefined ||
    declarator.id.type !== "Identifier" ||
    declarator.id.name !== "meta"
  ) {
    throw fail("meta", "the first statement must declare `meta`", declaration, filename);
  }
  if (declarator.init === undefined || declarator.init === null) {
    throw fail("meta", "meta must be initialized with an object literal", declarator, filename);
  }
  let meta: WorkflowMeta;
  try {
    meta = validateMeta(literalValue(declarator.init, filename));
  } catch (error) {
    if (error instanceof MetaValidationError) {
      throw fail("meta", error.message, declarator.init, filename);
    }
    throw error;
  }

  for (const statement of program.body) {
    if (statement === first) continue;
    walk(statement, (node) => {
      switch (node.type) {
        case "ImportDeclaration":
          throw fail(
            "import",
            "static import is not allowed in workflow scripts; put library work inside an agent",
            node,
            filename,
          );
        case "ExportAllDeclaration":
        case "ExportDefaultDeclaration":
          throw fail("export", "workflow scripts may only export meta", node, filename);
        case "ExportNamedDeclaration":
          throw fail("export", "workflow scripts may only export meta", node, filename);
        case "ImportExpression":
          throw fail(
            "import",
            "import() is not allowed in workflow scripts; the run must fail before it starts",
            node,
            filename,
          );
        default: {
          const call = workflowCallCallee(node);
          if (call !== undefined && nestingDepth > 0) {
            throw fail(
              "nested-workflow",
              `workflow() cannot be called from a nested workflow (depth ${nestingDepth + 1}); only one level of nesting is allowed`,
              call,
              filename,
            );
          }
        }
      }
    });
  }

  // 用空格等长替换 `export ` 区间时必须保留换行：`export\nconst meta` 与跨行注释
  // 都是合法模块写法，吃掉换行会让 QuickJS 报错行号整体前移。
  const blankedExport =
    first.type === "ExportNamedDeclaration"
      ? source.slice(metaStart, declaration.start).replace(/[^\r\n]/gu, " ")
      : "";
  const body =
    first.type === "ExportNamedDeclaration"
      ? source.slice(0, metaStart) + blankedExport + source.slice(declaration.start)
      : source;

  return { meta, body, filename, metaStart, metaEnd };
}
