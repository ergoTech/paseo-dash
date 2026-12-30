import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * Two siblings with one `key` make React lose track of one of them: the old element stays on screen
 * and a later render adds another, as Live did with its Review section. The app's build says nothing
 * about it, so the source is checked: no element has two children whose `key` is written the same.
 */

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function keyOf(attributes: ts.JsxAttributes): string[] {
  const key = attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === "key");
  return key?.initializer ? [key.initializer.getText()] : [];
}

/** The keys one child of an element may render; the branches of a condition take the same place. */
function keysAt(node: ts.Node): string[] {
  if (ts.isJsxElement(node)) return keyOf(node.openingElement.attributes);
  if (ts.isJsxSelfClosingElement(node)) return keyOf(node.attributes);
  if (ts.isJsxExpression(node)) return node.expression ? keysAt(node.expression) : [];
  if (ts.isParenthesizedExpression(node)) return keysAt(node.expression);
  if (ts.isConditionalExpression(node)) return [...keysAt(node.whenTrue), ...keysAt(node.whenFalse)];
  if (ts.isBinaryExpression(node)) return keysAt(node.right);
  // A list (`.map`) is a nested array: React keeps its keys apart from its siblings'.
  return [];
}

function duplicateKeys(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
      const seen = new Set<string>();
      for (const child of node.children) {
        for (const key of new Set(keysAt(child))) {
          if (seen.has(key)) found.push(`${file}:${source.getLineAndCharacterOfPosition(child.getStart()).line + 1} key=${key}`);
          seen.add(key);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test("the key check finds two siblings with one key, not the two branches of a condition", () => {
  assert.deepEqual(duplicateKeys("a.tsx", "const a = <View><A key={s} />{on ? <B key={s} /> : null}</View>;"), ["a.tsx:1 key={s}"]);
  assert.deepEqual(duplicateKeys("b.tsx", "const b = <View>{on ? <A key={s} /> : <B key={s} />}<C key={`c:${s}`} /></View>;"), []);
});

test("no element of the client has two children with one key", async () => {
  const files = (await readdir(join(ROOT, "client"), { recursive: true })).filter((name) => name.endsWith(".tsx")).map((name) => join("client", name));
  const found: string[] = [];
  for (const file of ["index.client.tsx", ...files]) found.push(...duplicateKeys(file, await readFile(join(ROOT, file), "utf8")));
  assert.deepEqual(found, []);
});
