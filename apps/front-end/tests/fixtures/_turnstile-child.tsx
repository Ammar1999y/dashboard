// Run by `tests/turnstile.test.ts` in a process of its own: React looks for a
// document once, when it loads, and other test files load it without one. Fails
// and passes the check through a stand-in for Cloudflare's script, and prints
// what the form showed and held.

import '@/scripts/test-preload';

import { JSDOM } from 'jsdom';

const { window: page } = new JSDOM('<!doctype html><body></body>', {
  url: 'http://localhost:3000/dash/sign-in',
  pretendToBeVisual: true,
});
const layoutStubs = {
  matchMedia: () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }),
};
Object.assign(page, layoutStubs);
for (const name of Object.getOwnPropertyNames(page))
  if (!(name in globalThis))
    Reflect.set(globalThis, name, Reflect.get(page, name));

// The widget waits half a second between reloads and eight for its script: both
// ten times shorter here, and every other wait as it is.
const RELOAD_MS = 500;
const { setTimeout: wait, setInterval: every } = globalThis;
const shorter = (ms = 0) => (ms >= RELOAD_MS ? ms / 10 : ms);
const shortened = {
  setTimeout: (run: () => void, ms?: number) => wait(run, shorter(ms)),
  setInterval: (run: () => void, ms?: number) => every(run, shorter(ms)),
};
Object.assign(page, shortened);
Object.assign(globalThis, layoutStubs, {
  ...shortened,
  window: page,
  document: page.document,
  navigator: page.navigator,
  location: page.location,
  Event: page.Event,
});

const { createRoot } = await import('react-dom/client');
const { FormProvider, useForm } = await import('react-hook-form');
const { default: TurnstileWidget } =
  await import('@/components/dash/auth/turnstile');

/** The library does not export it, only the script it declares. */
type RenderParameters = NonNullable<
  Parameters<NonNullable<Window['turnstile']>['render']>[1]
>;

/** The widgets standing, by the id the script would have given each. */
const widgets = new Map<string, RenderParameters>();
let rendered = 0;
const script = {
  render(_: HTMLElement, params: RenderParameters) {
    rendered += 1;
    widgets.set(`widget-${rendered}`, params);
    return `widget-${rendered}`;
  },
  remove: (id: string) => widgets.delete(id),
  reset() {},
  execute() {},
  getResponse() {},
  isExpired: () => false,
};

async function until<T>(read: () => T | null | undefined | false): Promise<T> {
  for (let tries = 0; tries < 250; tries += 1) {
    const found = read();
    if (found) return found;
    await new Promise((resolve) => wait(resolve, 20));
  }
  throw new Error(`waited in vain for ${read}\n${document.body.innerHTML}`);
}

let captcha = () => '';
const Host = () => {
  const methods = useForm({ defaultValues: { captcha: '' } });
  captcha = () => methods.getValues('captcha');
  return (
    <FormProvider {...methods}>
      <TurnstileWidget />
    </FormProvider>
  );
};
const host = document.createElement('div');
document.body.append(host);
createRoot(host).render(<Host />);

const alert = () => host.querySelector('[role=alert]');
const line = () => alert()?.textContent ?? '';
/** The widget in use. One that only marks a reload has no script tag beside it. */
const standing = () =>
  document.querySelector('#turnstile-script') && [...widgets.values()].at(-1);
/** Fails the widget in use, and waits for the one that replaces it, or the line. */
async function fail() {
  const last = await until(standing);
  last['error-callback']?.('600010');
  await until(() => alert() ?? (standing() !== last && standing()));
  return line();
}
const retry = () => alert()?.querySelector('button')?.click();

// A script that never arrives: blocked, or no connection.
const waited = await until(line);
const scriptless = { waited, widgets: rendered };

Object.assign(page, { turnstile: script });
retry();
await until(standing);
const back = line();
const refused = [await fail(), await fail(), await fail()];
const heldWhenRefused = captcha();
// React takes the last widget down just after it shows the line.
const takenDown = await until(() => widgets.size === 0);

retry();
await until(standing);
const afterRetry = [await fail(), await fail()];
(await until(standing)).callback?.('a-token');
const token = captcha();
const afterToken = [await fail(), await fail(), await fail()];

console.log(
  JSON.stringify({
    scriptless,
    back,
    refused,
    heldWhenRefused,
    takenDown,
    afterRetry,
    token,
    afterToken,
  })
);
process.exit(0);
