// Run by `tests/next-config.test.ts`: `next.config.js` reads its environment as
// it loads, so each answer is a process of its own. Addressed by URL, as a
// literal import would type-check the file, which is plain JavaScript.

const { href } = new URL('../../next.config.js', import.meta.url);
const { default: config } = (await import(href)) as {
  default: {
    headers: () => Promise<
      { source: string; headers: { key: string; value: string }[] }[]
    >;
    rewrites: () => Promise<{ source: string; destination: string }[]>;
  };
};
const [everyPage] = await config.headers();
console.log(
  JSON.stringify({
    source: everyPage?.source ?? null,
    headers: Object.fromEntries(
      (everyPage?.headers ?? []).map(({ key, value }) => [
        key.toLowerCase(),
        value,
      ])
    ),
    rewrites: await config.rewrites(),
  })
);
