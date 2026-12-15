import { expect, test } from 'bun:test';

import katex from 'katex';

import { equationOptions } from '@/components/editor/styles';

const DEFINE = String.raw`\gdef\leak{x}`;
const USE = String.raw`\leak`;
/** What `\leak` renders as once defined; undefined, it is the error text. */
const EXPANDED = '<mi>x</mi>';

test('one equation cannot redefine the commands of the next', () => {
  // The control: one options object carries the definition over.
  const shared = equationOptions();
  katex.renderToString(DEFINE, shared);
  expect(katex.renderToString(USE, shared)).toContain(EXPANDED);

  katex.renderToString(DEFINE, equationOptions());
  expect(katex.renderToString(USE, equationOptions())).not.toContain(EXPANDED);
  expect(
    katex.renderToString(String.raw`\f{a}{b}`, equationOptions())
  ).toContain('<mi>f</mi>');
});
