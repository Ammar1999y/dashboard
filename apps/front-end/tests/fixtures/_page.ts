// The browser page of the tests that mount components. Imported first, in a
// process of its own (`tests/dom.test.ts`): React looks for a document once,
// when it loads, and the other test files load it without one.

import { afterEach } from 'bun:test';
import type { ReactNode } from 'react';

import { JSDOM } from 'jsdom';

const { window: page } = new JSDOM('<!doctype html><html dir="rtl"><body>', {
  url: 'http://localhost:3000/dash',
  pretendToBeVisual: true,
});

class Observer {
  observe() {}
  unobserve() {}
  disconnect() {}
}
const layoutStubs = {
  matchMedia: () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }),
  ResizeObserver: Observer,
  IntersectionObserver: Observer,
  scrollTo() {},
};
Object.assign(page, layoutStubs);
Object.assign(page.document, { fonts: new page.EventTarget() });
page.Element.prototype.scrollIntoView = () => {};
page.Element.prototype.hasPointerCapture = () => false;
for (const name of Object.getOwnPropertyNames(page))
  if (!(name in globalThis))
    Reflect.set(globalThis, name, Reflect.get(page, name));
Object.assign(globalThis, layoutStubs, {
  window: page,
  document: page.document,
  navigator: page.navigator,
  location: page.location,
  Event: page.Event,
  CustomEvent: page.CustomEvent,
  KeyboardEvent: page.KeyboardEvent,
  addEventListener: page.addEventListener.bind(page),
  removeEventListener: page.removeEventListener.bind(page),
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');

const mounted = new Set<() => Promise<void>>();

export async function mount(node: ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const unmount = async () => {
    mounted.delete(unmount);
    await act(async () => root.unmount());
    host.remove();
  };
  mounted.add(unmount);
  await act(async () => root.render(node));
  return {
    host,
    unmount,
    render: (next: ReactNode) => act(async () => root.render(next)),
  };
}

afterEach(async () => {
  for (const unmount of mounted) await unmount();
  document.body.replaceChildren();
});

/** Lets requests answer and effects run. */
export const settle = (ms = 20) => act(() => Bun.sleep(ms));

export function find<T extends Element = HTMLElement>(selector: string): T {
  const found = document.querySelector<T>(selector);
  if (!found) throw new Error(`No ${selector} in\n${document.body.innerHTML}`);
  return found;
}

export async function type(selector: string, text: string) {
  const field = find<HTMLInputElement>(selector);
  const { set } =
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value') ??
    {};
  await act(async () => {
    set?.call(field, text);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

export const click = (target: Element) =>
  act(async () => {
    target.dispatchEvent(
      new page.MouseEvent('click', { bubbles: true, cancelable: true })
    );
  });

export const hover = (target: Element) =>
  act(async () => {
    target.dispatchEvent(new Event('pointerover', { bubbles: true }));
  });

export const focus = (target: HTMLElement) => act(async () => target.focus());

export const press = (target: Element, key: string) =>
  act(async () => {
    target.dispatchEvent(
      new page.KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
      })
    );
  });

export async function submit() {
  await act(async () => {
    find('form').dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true })
    );
  });
  await settle();
}
