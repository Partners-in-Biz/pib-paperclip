import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseSync } from "oxc-parser";

/**
 * Structural spec support (PAR-17491, plan PAR-16697 rev 4 stage 1b, "Target
 * design" 2): finds every `issueService` task write (`create`, `createChild`,
 * `addComment`, `update`) whose arguments name an agent actor
 * (`createdByAgentId`, `actorAgentId` or `agentId` with a value that is not
 * `null`/`undefined`). The receiver is an inline `issueService(...)` call or a
 * name bound in the same file to `issueService(...)` (or typed
 * `ReturnType<typeof issueService>`). `hasAgentWrite` is true when the
 * arguments carry an `agentWrite` property.
 */

export const AGENT_TASK_WRITE_METHODS = ["create", "createChild", "addComment", "update"] as const;
const AGENT_ACTOR_KEYS = new Set(["createdByAgentId", "actorAgentId", "agentId"]);

export type AgentTaskWriteCall = {
  file: string;
  line: number;
  functionName: string;
  method: (typeof AGENT_TASK_WRITE_METHODS)[number];
  hasAgentWrite: boolean;
};

// oxc-parser returns an ESTree tree; only the fields read here are typed.
type AstNode = { type: string; start: number; end: number; [key: string]: unknown };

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

function unwrap(node: unknown): unknown {
  let current = node;
  while (isNode(current) && (current.type === "TSAsExpression" || current.type === "AwaitExpression"
    || current.type === "ParenthesizedExpression" || current.type === "TSNonNullExpression"
    || current.type === "TSSatisfiesExpression" || current.type === "TSTypeAssertion")) {
    current = current.expression ?? current.argument;
  }
  return current;
}

function isIssueServiceCall(node: unknown): boolean {
  const call = unwrap(node);
  return isNode(call) && call.type === "CallExpression" && nameOf(call.callee) === "issueService";
}

/** Names bound to `issueService(...)` or typed `ReturnType<typeof issueService>` anywhere in the file. */
function issueServiceNames(program: AstNode, text: string): Set<string> {
  const names = new Set<string>();
  const visit = (node: AstNode) => {
    if (node.type === "VariableDeclarator" && isIssueServiceCall(node.init)) {
      const name = nameOf(node.id);
      if (name) names.add(name);
    }
    if ((node.type === "Identifier" || node.type === "PropertyDefinition" || node.type === "TSPropertySignature")
      && isNode(node.typeAnnotation)) {
      const annotation = text.slice(node.typeAnnotation.start, node.typeAnnotation.end);
      const name = node.type === "Identifier" ? nameOf(node) : nameOf(node.key);
      if (name && /ReturnType<\s*typeof\s+issueService\s*>/.test(annotation)) names.add(name);
    }
    for (const child of children(node)) visit(child);
  };
  visit(program);
  return names;
}

function isIssueServiceReceiver(node: unknown, names: Set<string>): boolean {
  const receiver = unwrap(node);
  if (isIssueServiceCall(receiver)) return true;
  if (!isNode(receiver)) return false;
  if (receiver.type === "Identifier") return names.has(receiver.name as string);
  // `deps.issuesSvc`, `this.issues`: the property name is the binding.
  if (receiver.type === "MemberExpression" && !receiver.computed) return names.has(nameOf(receiver.property) ?? "");
  return false;
}

function isNullish(node: unknown): boolean {
  const value = unwrap(node);
  if (!isNode(value)) return false;
  if (value.type === "Literal" && value.value === null) return true;
  return value.type === "Identifier" && value.name === "undefined";
}

type Declaration = { literal: AstNode; scopeStart: number; scopeEnd: number };

const FUNCTION_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

/** Every `const x = {...}` in the file, by name, with the function (or file) it is declared in. */
function objectDeclarations(program: AstNode): Map<string, Declaration[]> {
  const out = new Map<string, Declaration[]>();
  const visit = (node: AstNode, scope: AstNode) => {
    const inner = FUNCTION_TYPES.has(node.type) ? node : scope;
    if (node.type === "VariableDeclarator") {
      const name = nameOf(node.id);
      const init = unwrap(node.init);
      if (name && isNode(init) && init.type === "ObjectExpression") {
        out.set(name, [...(out.get(name) ?? []), { literal: init, scopeStart: scope.start, scopeEnd: scope.end }]);
      }
    }
    for (const child of children(node)) visit(child, inner);
  };
  visit(program, program);
  return out;
}

/**
 * Property keys in the object literals of the arguments, not inside nested
 * functions. An argument or spread that names a `const x = {...}` declared
 * earlier in an enclosing function (or the file) reads that literal.
 */
function argumentProperties(args: AstNode[], declarations: Map<string, Declaration[]>, at: number): AstNode[] {
  const out: AstNode[] = [];
  const seen = new Set<AstNode>();
  const visit = (node: AstNode) => {
    if (seen.has(node)) return;
    seen.add(node);
    if (node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression") return;
    if (node.type === "Property") out.push(node);
    if (node.type === "Identifier") {
      const declaration = (declarations.get(node.name as string) ?? [])
        .filter((candidate) => candidate.literal.start < at && candidate.scopeStart <= at && at < candidate.scopeEnd).at(-1);
      if (declaration) visit(declaration.literal);
      return;
    }
    for (const child of children(node)) visit(child);
  };
  for (const arg of args) visit(arg);
  return out;
}

/** The agent-actor task writes in one source text. */
export function findAgentTaskWriteCalls(file: string, text: string): AgentTaskWriteCall[] {
  if (!/\bissueService\b/.test(text)) return [];
  const { program } = parseSync(file, text) as unknown as { program: AstNode };
  const names = issueServiceNames(program, text);
  const declarations = objectDeclarations(program);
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
  const calls: AgentTaskWriteCall[] = [];
  const visit = (node: AstNode, parent: AstNode | undefined, names_: string[]) => {
    const own = functionName(node, parent);
    const scope = own ? [...names_, own] : names_;
    if (node.type === "CallExpression" && isNode(node.callee) && node.callee.type === "MemberExpression" && !node.callee.computed) {
      const method = nameOf(node.callee.property);
      if ((AGENT_TASK_WRITE_METHODS as readonly string[]).includes(method ?? "") && isIssueServiceReceiver(node.callee.object, names)) {
        const properties = argumentProperties(node.arguments as AstNode[], declarations, node.start);
        const agentActor = properties.some((property) => !property.computed && AGENT_ACTOR_KEYS.has(nameOf(property.key) ?? "")
          && !isNullish(property.value));
        if (agentActor) {
          calls.push({
            file,
            line: lineOf(node.start),
            functionName: scope.length > 0 ? scope.join(" > ") : "<module>",
            method: method as AgentTaskWriteCall["method"],
            hasAgentWrite: properties.some((property) => !property.computed && nameOf(property.key) === "agentWrite"),
          });
        }
      }
    }
    for (const child of children(node)) visit(child, node, scope);
  };
  visit(program, undefined, []);
  return calls;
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

/** Every agent-actor task write under `server/src/{routes,services,modules}`, paths relative to `server/src`. */
export function scanAgentTaskWriteCalls(serverSrc: string): AgentTaskWriteCall[] {
  return ["routes", "services", "modules"].flatMap((dir) => sourceFiles(path.join(serverSrc, dir))).flatMap((full) =>
    findAgentTaskWriteCalls(path.relative(serverSrc, full).split(path.sep).join("/"), readFileSync(full, "utf8")));
}
