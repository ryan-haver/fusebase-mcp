/** Check literal tool calls in the live suites without opening a workspace or evaluating test code. */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

interface ToolSignature {
  name: string;
  parameters: readonly string[];
  required: readonly string[];
}

function literalKey(key: ts.PropertyName | undefined) {
  if (!key) return undefined;
  if (ts.isComputedPropertyName(key)) return ts.isStringLiteralLike(key.expression) ? key.expression.text : undefined;
  if (ts.isStringLiteralLike(key) || ts.isIdentifier(key) || ts.isNumericLiteral(key)) return key.text;
  return undefined;
}

/** A spread or a computed property could supply a required argument. Still reject known extraneous keys. */
export function checkLiveSource(filename: string, code: string, signatures: ReadonlyMap<string, ToolSignature>) {
  const source = ts.createSourceFile(filename, code, ts.ScriptTarget.Latest, true);
  let checked = 0;
  const problems: string[] = [];

  function inspect(call: ts.CallExpression) {
    if (!ts.isIdentifier(call.expression) || call.expression.text !== "callTool") return;
    const [, name, args] = call.arguments;
    if (!name || !ts.isStringLiteralLike(name)) return;
    const location = source.getLineAndCharacterOfPosition(call.getStart()).line + 1;
    const prefix = `${filename}:${location} ${name.text}`;
    const signature = signatures.get(name.text);
    if (!signature) {
      problems.push(`${prefix} is not registered.`);
      return;
    }
    if (args && !ts.isObjectLiteralExpression(args)) return;
    checked++;
    const keys = (args?.properties ?? []).map(prop => literalKey(prop.name));
    const extra = keys.filter(key => key !== undefined && !signature.parameters.includes(key));
    const missing = keys.includes(undefined) ? [] : signature.required.filter(key => !keys.includes(key));
    if (extra.length) problems.push(`${prefix} has unknown arguments ${extra.join(", ")}.`);
    if (missing.length) problems.push(`${prefix} is missing ${missing.join(", ")}.`);
  }

  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) inspect(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { checked, problems };
}

export function auditLiveContracts(tools: readonly ToolSignature[]) {
  const root = fileURLToPath(new URL("../../tests/live/", import.meta.url));
  const signatures = new Map(tools.map(tool => [tool.name, tool]));
  let checked = 0;
  const problems: string[] = [];
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" }).sort()) {
    if (!file.endsWith(".ts")) continue;
    const report = checkLiveSource(file, readFileSync(join(root, file), "utf8"), signatures);
    checked += report.checked;
    problems.push(...report.problems);
  }
  if (!checked) problems.push("No literal tool calls found in tests/live. Check the test harness.");
  return { checked, problems };
}
