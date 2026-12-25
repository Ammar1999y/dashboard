import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';

import { JSDOM } from 'jsdom';

const { createDialog } = await import('@/lib/dialogs');

const DOM = ['document', 'HTMLElement'] as const;
const before = DOM.map((name) => ({
  name,
  value: Reflect.get(globalThis, name) as unknown,
}));
const { window } = new JSDOM('');
beforeAll(() => {
  for (const name of DOM) Reflect.set(globalThis, name, window[name]);
});
afterAll(() => {
  for (const { name, value } of before)
    if (value === undefined) Reflect.deleteProperty(globalThis, name);
    else Reflect.set(globalThis, name, value);
});

let button: HTMLElement;
beforeEach(() => {
  document.body.innerHTML =
    '<nav><a href="/">الرئيسية</a></nav><main tabindex="-1"><button>اعتماد</button></main>';
  const found = document.querySelector('button');
  if (!found) throw new Error('no button');
  button = found;
  button.focus();
});

const closed = (after: () => void = () => undefined, isReset = false) => {
  const dialog = createDialog();
  dialog.open();
  button.blur();
  after();
  dialog.close();
  if (isReset) dialog.reset();
  let prevented = false;
  dialog.restoreFocus({ preventDefault: () => (prevented = true) });
  return prevented;
};

test('a closed dialog gives the focus back to what opened it', () => {
  expect(closed()).toBeTrue();
  expect(document.activeElement).toBe(button);
});

test('where the action took its own button away, the page has the focus', () => {
  expect(closed(() => button.remove())).toBeTrue();
  expect(document.activeElement).toBe(document.querySelector('main'));
});

test('a dialog reset before it has gone, its row decided, leaves the focus on the page', () => {
  expect(closed(() => button.remove(), true)).toBeTrue();
  expect(document.activeElement).toBe(document.querySelector('main'));
});

test('focus moved elsewhere by a click stays there', () => {
  closed(() => {
    button.remove();
    document.querySelector('a')?.focus();
  });
  expect(document.activeElement).toBe(document.querySelector('a'));
});
