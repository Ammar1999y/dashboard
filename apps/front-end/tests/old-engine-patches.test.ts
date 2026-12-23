import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import { JSDOM } from 'jsdom';
import { createSlateEditor, NodeApi } from 'platejs';

import { createBaseEditorKit } from '@/components/editor/editor-base-kit';
import { DocxKit } from '@/components/editor/plugins/docx-kit';

// The checks for the patches in `patches/`, which an update to a patched
// package silently drops.

describe('pasting HTML into the editor', () => {
  // jsdom's MathML elements have neither `style` nor `dataset`, as in Chrome
  // before 109.
  const { window } = new JSDOM();
  const GLOBALS = ['Node', 'DOMParser'] as const;
  const saved = GLOBALS.map((name): unknown => Reflect.get(globalThis, name));
  beforeAll(() => {
    for (const name of GLOBALS) Reflect.set(globalThis, name, window[name]);
  });
  afterAll(() => {
    for (const [index, name] of GLOBALS.entries())
      Reflect.set(globalThis, name, saved[index]);
  });

  /** The editor after a paste, through the same `insertData` a real one takes. */
  const pasted = (html: string, rtf = '') => {
    const editor = createSlateEditor({
      plugins: [...createBaseEditorKit(), ...DocxKit],
      value: [{ type: 'p', children: [{ text: '' }] }],
    });
    editor.tf.select(editor.api.start([]));
    const clipboard = {
      files: { length: 0 },
      getData: (type: string) =>
        ({ 'text/html': html, 'text/rtf': rtf })[type] ?? '',
    };
    editor.tf.insertData(clipboard as unknown as DataTransfer);
    return editor;
  };
  const paste = (html: string, rtf?: string) =>
    NodeApi.string(pasted(html, rtf));

  test('the engine under test lacks what the patches guard', () => {
    const math = window.document.createElementNS(
      'http://www.w3.org/1998/Math/MathML',
      'math'
    );
    expect(Reflect.get(math, 'style')).toBeUndefined();
    expect(Reflect.get(math, 'dataset')).toBeUndefined();
  });

  test.each([
    ['<p>a <math><mi>x</mi><mo>=</mo><mn>2</mn></math> b</p>', 'a x=2b'],
    [
      '<p><b><math><mi>x</mi></math></b> <u><math><mi>y</mi></math></u></p>',
      'xy',
    ],
    ['<p><a href="https://a.b"><math><mi>x</mi></math></a></p>', 'x'],
    // Plate matches any element carrying its static class, whatever its tag.
    [
      '<p><math class="slate-p slate-color slate-list"><mi>x</mi></math></p>',
      'x',
    ],
    // Word markup runs the docx cleaner, which copies block styles.
    ['<p class="MsoNormal"><math><mi style="color:red">x</mi></math></p>', 'x'],
  ])('%s keeps its text', (html, text) => {
    expect(paste(html)).toBe(text);
  });

  test('a stylesheet in the paste reaches the text it selects', () => {
    // Through juice, whose selector engine needs the domutils patch.
    const editor = pasted(
      '<style><!-- p.MsoNormal > span {color:red} --></style>' +
        '<p class="MsoNormal"><span>x</span> y</p>'
    );
    expect(
      [...NodeApi.texts(editor)].map(([node]) => [node.text, node.color])
    ).toEqual([
      ['x', 'red'],
      [' y', undefined],
    ]);
  });

  test('a styled formula pasted from Word keeps its text', () => {
    expect(
      paste('<p><math><mi style="color:red">x</mi></math></p>', '{\\rtf1}')
    ).toBe('x');
  });
});

test('markdown autolinks parse without lookbehind', async () => {
  // Lookbehind is a syntax error before Safari 16.4: one in the bundle stops
  // the editor loading there.
  const entry = Bun.resolveSync(
    'mdast-util-gfm-autolink-literal',
    Bun.resolveSync(
      'mdast-util-gfm',
      Bun.resolveSync('remark-gfm', import.meta.dir)
    )
  );
  const source = await Bun.file(
    new URL('lib/index.js', Bun.pathToFileURL(entry))
  ).text();
  expect(source).not.toMatch(/\(\?<[=!]/);

  const editor = createSlateEditor({ plugins: createBaseEditorKit() });
  const text = 'see www.a.com, d@e.net and xmpp:f@g.com; not xwww.b.com';
  const urls = [
    ...JSON.stringify(editor.api.markdown.deserialize(text)).matchAll(
      /"url":"([^"]+)"/g
    ),
  ].map(([, url]) => url);
  expect(urls).toEqual([
    'http://www.a.com',
    'mailto:d@e.net',
    'mailto:f@g.com',
  ]);
});

test('a long run without spaces keeps the original import cost', () => {
  // Checking the boundary after the match instead of in the pattern made each
  // candidate rescan the rest of the run: 2 s for these, against 20 ms.
  const editor = createSlateEditor({ plugins: createBaseEditorKit() });
  for (const run of ['a'.repeat(64_000), 'awww.'.repeat(12_800)]) {
    const start = performance.now();
    editor.api.markdown.deserialize(run);
    expect(performance.now() - start).toBeLessThan(500);
  }
});
