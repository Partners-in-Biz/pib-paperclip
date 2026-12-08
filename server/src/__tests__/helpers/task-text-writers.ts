import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseSync } from "oxc-parser";

/**
 * Structural spec support (PAR-17366, plan PAR-16697 rev 4 stage 1a): finds
 * every write to a task's title, description, assignee or parent in server
 * source. A write is an `.update(<issues table>).set({...})` chain or an
 * `.insert(<issues table>)`. The table may be imported under another name
 * (`issues as issueRows`). A `.set(patch)` whose object is not a literal, or
 * a literal with a spread, counts as a write of every column, because the
 * scanner cannot see its keys.
 */

export const TASK_TEXT_COLUMNS = ["title", "description", "assigneeAgentId", "assigneeUserId", "parentId"] as const;

export type TaskTextWrite = {
  file: string;
  line: number;
  functionName: string;
  kind: "update" | "insert";
  columns: string[];
  /**
   * The scanner cannot read the columns: a `.set(patch)` variable, a spread, or
   * an insert (its rows are not read). `columns` then lists all five.
   */
  opaque: boolean;
  /** The innermost named function around the write calls a people writer. */
  callsPeopleWriter: boolean;
};

const PEOPLE_WRITER_CALL = /\b(addTaskPeople|addTaskPersonForAction|addTaskPeopleForIssueUpdate|resolveTaskInteraction)\(/;

// oxc-parser returns an ESTree tree; only the fields read here are typed.
type AstNode = { type: string; start: number; [key: string]: unknown };

function isNode(value: unknown): value is AstNode {
  return typeof value === "object" && value !== null && typeof (value as AstNode).type === "string";
}

function children(node: AstNode): AstNode[] {
  const out: AstNode[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent") continue;
    if (Array.isArray(value)) out.push(...value.filter(isNode));
    else if (isNode(value)) out.push(value);
  }
  return out;
}

function nameOf(node: unknown): string | null {
  if (!isNode(node)) return null;
  if (node.type === "Identifier") return node.name as string;
  if (node.type === "PrivateIdentifier") return `#${node.name as string}`;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  return null;
}

function issuesTableNames(program: AstNode): Set<string> {
  const names = new Set<string>();
  for (const statement of program.body as AstNode[]) {
    if (statement.type !== "ImportDeclaration" || (statement.source as AstNode).value !== "@paperclipai/db") continue;
    for (const specifier of statement.specifiers as AstNode[]) {
      if (specifier.type === "ImportSpecifier" && nameOf(specifier.imported) === "issues") {
        names.add(nameOf(specifier.local)!);
      }
    }
  }
  return names;
}

function functionName(node: AstNode, parent: AstNode | undefined): string | null {
  if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression") {
    const own = nameOf(node.id);
    if (own) return own;
  }
  if (node.type !== "FunctionExpression" && node.type !== "ArrowFunctionExpression" && node.type !== "FunctionDeclaration") {
    return null;
  }
  if (parent?.type === "Property" || parent?.type === "MethodDefinition" || parent?.type === "PropertyDefinition") {
    return nameOf(parent.key);
  }
  if (parent?.type === "VariableDeclarator") return nameOf(parent.id);
  return null;
}

function setColumns(argument: unknown): { columns: string[]; opaque: boolean } {
  if (!isNode(argument) || argument.type !== "ObjectExpression") return { columns: [...TASK_TEXT_COLUMNS], opaque: true };
  const columns = new Set<string>();
  let opaque = false;
  for (const property of argument.properties as AstNode[]) {
    if (property.type === "SpreadElement") {
      opaque = true;
      for (const column of TASK_TEXT_COLUMNS) columns.add(column);
      continue;
    }
    const name = property.computed ? null : nameOf(property.key);
    if (name && (TASK_TEXT_COLUMNS as readonly string[]).includes(name)) columns.add(name);
  }
  return { columns: [...columns], opaque };
}

/** The task-text writes in one source text. */
export function findTaskTextWrites(file: string, text: string): TaskTextWrite[] {
  const { program } = parseSync(file, text) as unknown as { program: AstNode };
  const tables = issuesTableNames(program);
  if (tables.size === 0) return [];
  if (![...tables].some((table) => new RegExp(`\\b(update|insert)\\(\\s*${table}\\b|insertRowsInChunks\\([^,]+,\\s*${table}\\b`).test(text))) {
    return [];
  }
  const lineStarts = [0];
  for (let index = 0; index < text.length; index += 1) if (text[index] === "\n") lineStarts.push(index + 1);
  const lineOf = (offset: number) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (lineStarts[middle]! <= offset) low = middle; else high = middle - 1;
    }
    return low + 1;
  };
  const writes: TaskTextWrite[] = [];
  const visit = (node: AstNode, ancestors: AstNode[], names: string[], named: AstNode | null) => {
    const own = functionName(node, ancestors[ancestors.length - 1]);
    const scope = own ? [...names, own] : names;
    const body = own ? node : named;
    const callsPeopleWriter = () => body ? PEOPLE_WRITER_CALL.test(text.slice(body.start, (body as { end: number }).end)) : false;
    if (node.type === "CallExpression" && isNode(node.callee) && node.callee.type === "MemberExpression") {
      const method = nameOf(node.callee.property);
      const [table] = node.arguments as AstNode[];
      if ((method === "update" || method === "insert") && table?.type === "Identifier" && tables.has(table.name as string)) {
        let read = { columns: [...TASK_TEXT_COLUMNS] as string[], opaque: true };
        if (method === "update") {
          // `.update(issues).set(x)`: the member access and call above this one.
          const access = ancestors[ancestors.length - 1];
          const call = ancestors[ancestors.length - 2];
          if (access?.type === "MemberExpression" && nameOf(access.property) === "set" && call?.type === "CallExpression") {
            read = setColumns((call.arguments as AstNode[])[0]);
          }
        }
        const columns = read.columns;
        if (columns.length > 0) {
          writes.push({
            file,
            line: lineOf(node.start),
            functionName: scope.length > 0 ? scope.join(" > ") : "<module>",
            kind: method,
            columns: columns.sort(),
            opaque: read.opaque,
            callsPeopleWriter: callsPeopleWriter(),
          });
        }
      }
    }
    // Bulk inserts: `insertRowsInChunks(tx, issues, rows)`.
    if (node.type === "CallExpression" && nameOf(node.callee) === "insertRowsInChunks") {
      const table = (node.arguments as AstNode[])[1];
      if (table?.type === "Identifier" && tables.has(table.name as string)) {
        writes.push({
          file, line: lineOf(node.start), functionName: scope.length > 0 ? scope.join(" > ") : "<module>",
          kind: "insert", columns: [...TASK_TEXT_COLUMNS].sort(), opaque: true, callsPeopleWriter: callsPeopleWriter(),
        });
      }
    }
    ancestors.push(node);
    for (const child of children(node)) visit(child, ancestors, scope, body);
    ancestors.pop();
  };
  visit(program, [], [], null);
  return writes;
}

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory)) {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "__tests__" || entry === "node_modules") continue;
      files.push(...sourceFiles(full));
    } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts") && !entry.endsWith(".d.ts")) {
      files.push(full);
    }
  }
  return files;
}

/** Every task-text write in `server/src`, paths relative to it. */
export function scanTaskTextWrites(serverSrc: string): TaskTextWrite[] {
  return sourceFiles(serverSrc).flatMap((full) => {
    const text = readFileSync(full, "utf8");
    return /\bissues\b/.test(text) ? findTaskTextWrites(path.relative(serverSrc, full).split(path.sep).join("/"), text) : [];
  });
}

export type InteractionAnswerWrite = {
  file: string;
  line: number;
  functionName: string;
  /** The update chain pipes its returned rows into `resolveTaskInteraction`. */
  funnelled: boolean;
};

/**
 * Interaction answers in one source text: `.update(<issueThreadInteractions>)
 * .set({...})` whose object names `resolvedByUserId` (or cannot be read). F13
 * funnels each through `resolveTaskInteraction` (census section 3).
 */
export function findInteractionAnswerWrites(file: string, text: string): InteractionAnswerWrite[] {
  if (!/issueThreadInteractions/.test(text)) return [];
  const { program } = parseSync(file, text) as unknown as { program: AstNode };
  const tables = new Set<string>();
  for (const statement of program.body as AstNode[]) {
    if (statement.type !== "ImportDeclaration" || (statement.source as AstNode).value !== "@paperclipai/db") continue;
    for (const specifier of statement.specifiers as AstNode[]) {
      if (specifier.type === "ImportSpecifier" && nameOf(specifier.imported) === "issueThreadInteractions") {
        tables.add(nameOf(specifier.local)!);
      }
    }
  }
  if (tables.size === 0) return [];
  let line = 1;
  let lineOffset = 0;
  const lineOf = (offset: number) => {
    if (offset < lineOffset) { line = 1; lineOffset = 0; }
    for (; lineOffset < offset; lineOffset += 1) if (text[lineOffset] === "\n") line += 1;
    return line;
  };
  const writes: InteractionAnswerWrite[] = [];
  const visit = (node: AstNode, ancestors: AstNode[], names: string[]) => {
    const own = functionName(node, ancestors[ancestors.length - 1]);
    const scope = own ? [...names, own] : names;
    if (node.type === "CallExpression" && isNode(node.callee) && node.callee.type === "MemberExpression"
      && nameOf(node.callee.property) === "update") {
      const [table] = node.arguments as AstNode[];
      const access = ancestors[ancestors.length - 1];
      const call = ancestors[ancestors.length - 2];
      if (table?.type === "Identifier" && tables.has(table.name as string)
        && access?.type === "MemberExpression" && nameOf(access.property) === "set" && call?.type === "CallExpression") {
        const argument = (call.arguments as AstNode[])[0];
        const answers = !isNode(argument) || argument.type !== "ObjectExpression"
          || (argument.properties as AstNode[]).some((property) =>
            property.type === "SpreadElement" || nameOf(property.key) === "resolvedByUserId");
        if (answers) {
          // The whole chain: climb while this node is the object of a member access or the callee of a call.
          let top: AstNode = node;
          for (let index = ancestors.length - 1; index >= 0; index -= 1) {
            const parent = ancestors[index]!;
            if ((parent.type === "MemberExpression" && parent.object === top) || (parent.type === "CallExpression" && parent.callee === top)) {
              top = parent;
            } else break;
          }
          writes.push({
            file, line: lineOf(node.start), functionName: scope.length > 0 ? scope.join(" > ") : "<module>",
            funnelled: /\bresolveTaskInteraction\(/.test(text.slice(top.start, (top as { end: number }).end)),
          });
        }
      }
    }
    ancestors.push(node);
    for (const child of children(node)) visit(child, ancestors, scope);
    ancestors.pop();
  };
  visit(program, [], []);
  return writes;
}

/** Every interaction answer in `server/src`, paths relative to it. */
export function scanInteractionAnswerWrites(serverSrc: string): InteractionAnswerWrite[] {
  return sourceFiles(serverSrc).flatMap((full) =>
    findInteractionAnswerWrites(path.relative(serverSrc, full).split(path.sep).join("/"), readFileSync(full, "utf8")));
}
