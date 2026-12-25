// A class no style is made for does nothing, and nothing else says so: a name
// that only Tailwind 4 has is dropped without a word.

import { expect, test } from 'bun:test';
import { join } from 'node:path';

import postcss from 'postcss';
import tailwind from 'tailwindcss';
import ts from 'typescript';

import tailwindConfig from '../tailwind.config';

/** It reads every source, which a loaded machine takes long over. */
const SLOW_MS = 30_000;

const ROOT = join(import.meta.dirname, '..');
const BUILDERS = new Set(['cn', 'clsx', 'cva', 'twMerge', 'classNames']);
/** Names read by a selector or a script, which style nothing themselves. */
const MARKERS =
  /^(?:(?:group|peer)(?:\/|$)|slate-|ignore-click-outside\/toolbar$)/;

const files = async (pattern: string) =>
  Promise.all(
    [...new Bun.Glob(pattern).scanSync(ROOT)].map(async (path) => ({
      path,
      text: await Bun.file(join(ROOT, path)).text(),
    }))
  );

const isCompared = (node: ts.Node) =>
  ts.isBinaryExpression(node.parent) &&
  [
    ts.SyntaxKind.EqualsEqualsEqualsToken,
    ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ].includes(node.parent.operatorToken.kind);

/** `cva`'s choice of its own variants, and the key a table of classes is read by. */
const isOption = (node: ts.Node) =>
  ts.isElementAccessExpression(node) ||
  (ts.isPropertyAssignment(node) && node.name.getText() === 'defaultVariants');

/** Every class in a `className` or handed to a builder, by where it is first seen. */
async function classesUsed(): Promise<Map<string, string>> {
  const used = new Map<string, string>();
  for (const { path, text } of await files('{components,pages}/**/*.tsx')) {
    const source = ts.createSourceFile(
      path,
      text,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    );
    const visit = (node: ts.Node, within: boolean): void => {
      let isClass = within;
      if (ts.isJsxAttribute(node))
        isClass = /className$/i.test(node.name.getText(source));
      else if (ts.isCallExpression(node))
        isClass = BUILDERS.has(node.expression.getText(source));
      else if (isOption(node)) isClass = false;
      else if (ts.isStringLiteralLike(node) && isClass && !isCompared(node))
        for (const name of node.text.split(/\s+/))
          if (name && !used.has(name)) used.set(name, path);
      ts.forEachChild(node, (child) => visit(child, isClass));
    };
    visit(source, false);
  }
  return used;
}

const NAMES = /\.((?:\\[0-9a-f]{1,6}\s?|\\.|[^\s.:>~+,()[\]\\])+)/gi;
const namesIn = (selector: string) =>
  [...selector.matchAll(NAMES)].map(([, name = '']) =>
    name.replaceAll(
      /\\(?:([0-9a-f]{1,6})\s?|(.))/gi,
      (_, code?: string, character?: string) =>
        code
          ? String.fromCodePoint(Number.parseInt(code, 16))
          : (character ?? '')
    )
  );

test(
  'every class used has a style',
  async () => {
    const used = await classesUsed();
    expect(used.size).toBeGreaterThan(1000);
    const { root } = await postcss([
      tailwind({
        ...tailwindConfig,
        content: [{ raw: [...used.keys()].join(' ') }],
      }),
    ]).process('@tailwind components; @tailwind utilities;', {
      from: undefined,
    });
    const styled = new Set<string>();
    root.walkRules(({ selector }) => {
      for (const name of namesIn(selector)) styled.add(name);
    });
    for (const { text } of await files('{styles,components}/**/*.css'))
      for (const name of namesIn(text)) styled.add(name);

    expect(
      [...used].filter(([name]) => !styled.has(name) && !MARKERS.test(name))
    ).toEqual([]);
  },
  SLOW_MS
);
