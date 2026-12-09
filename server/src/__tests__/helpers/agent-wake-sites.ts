import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseSync } from "oxc-parser";

/**
 * Structural spec support (PAR-17662 change 4, in the style of PAR-17366):
 * finds every wake site in server source whose requester can be an agent but
 * whose wake cause cannot name that agent's run. Such a wake stamps
 * `{ type: "agent", runId: null }`, so its run is classed `none` and the
 * reader lowers it at call time.
 *
 * A gap is:
 * - `queueIssueAssignmentWakeup({...})` whose `requestedByActorType` is not a
 *   "user"/"system" literal and that passes neither `causingRunId` nor
 *   `causingActor` (or whose argument the scanner cannot read);
 * - a `causingActor:` that is an agent literal with `runId: null` or no runId;
 * - a `causingActor: wakeCausingActorFromActorRef({...})` whose literal actor
 *   has no `runId` while its `actorType` is not a "user"/"system" literal.
 */

export type AgentWakeGap = {
  file: string;
  line: number;
  functionName: string;
  kind: "assignment_wakeup" | "agent_literal" | "actor_ref";
};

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

/** The properties of an object literal by key; null when a spread hides keys. */
function properties(node: unknown): Map<string, AstNode> | null {
  if (!isNode(node) || node.type !== "ObjectExpression") return null;
  const out = new Map<string, AstNode>();
  for (const property of node.properties as AstNode[]) {
    if (property.type === "SpreadElement") return null;
    const key = property.computed ? null : nameOf(property.key);
    if (key) out.set(key, (property.shorthand ? property.key : property.value) as AstNode);
  }
  return out;
}

function unwrap(node: AstNode | undefined): AstNode | undefined {
  let current = node;
  while (current && (current.type === "TSAsExpression" || current.type === "TSSatisfiesExpression" || current.type === "ParenthesizedExpression")) {
    current = current.expression as AstNode;
  }
  return current;
}

/** True when the requester can only be a person or the system. */
function neverAgent(node: AstNode | undefined): boolean {
  const value = unwrap(node);
  if (!value) return true; // absent: the wake is system work
  if (value.type === "Literal") return value.value === "user" || value.value === "system";
  if (value.type === "ConditionalExpression") {
    return neverAgent(value.consequent as AstNode) && neverAgent(value.alternate as AstNode);
  }
  return false;
}

function isNullLiteral(node: AstNode | undefined): boolean {
  const value = unwrap(node);
  return value?.type === "Literal" && value.value === null;
}

/** The agent wake gaps in one source text. */
export function findAgentWakeGaps(file: string, text: string): AgentWakeGap[] {
  if (!/queueIssueAssignmentWakeup\(|causingActor/.test(text)) return [];
  const { program } = parseSync(file, text) as unknown as { program: AstNode };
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
  const gaps: AgentWakeGap[] = [];
  const visit = (node: AstNode, ancestors: AstNode[], names: string[]) => {
    const own = functionName(node, ancestors[ancestors.length - 1]);
    const scope = own ? [...names, own] : names;
    const push = (kind: AgentWakeGap["kind"]) =>
      gaps.push({ file, line: lineOf(node.start), functionName: scope.length > 0 ? scope.join(" > ") : "<module>", kind });

    if (node.type === "CallExpression" && nameOf(node.callee) === "queueIssueAssignmentWakeup") {
      const input = properties((node.arguments as AstNode[])[0]);
      if (!input || (!input.has("causingRunId") && !input.has("causingActor") && !neverAgent(input.get("requestedByActorType")))) {
        push("assignment_wakeup");
      }
    }
    if (node.type === "Property" && !node.computed && nameOf(node.key) === "causingActor") {
      const value = unwrap(node.value as AstNode);
      const literal = properties(value);
      if (literal && nameOf(literal.get("type")) === "agent" && (!literal.has("runId") || isNullLiteral(literal.get("runId")))) {
        push("agent_literal");
      }
      if (value?.type === "CallExpression" && nameOf(value.callee) === "wakeCausingActorFromActorRef") {
        const actor = properties((value.arguments as AstNode[])[0]);
        if (actor && !actor.has("runId") && !neverAgent(actor.get("actorType"))) push("actor_ref");
      }
    }
    ancestors.push(node);
    for (const child of children(node)) visit(child, ancestors, scope);
    ancestors.pop();
  };
  visit(program, [], []);
  return gaps;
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

/** Every agent wake gap in `server/src`, paths relative to it. */
export function scanAgentWakeGaps(serverSrc: string): AgentWakeGap[] {
  return sourceFiles(serverSrc).flatMap((full) =>
    findAgentWakeGaps(path.relative(serverSrc, full).split(path.sep).join("/"), readFileSync(full, "utf8")));
}
