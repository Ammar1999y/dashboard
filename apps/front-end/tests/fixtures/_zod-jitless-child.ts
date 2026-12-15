// Run by `tests/zod-jitless.test.ts` in a process of its own, as zod settles
// whether it may compile once per process. Counts `Function` constructions
// while the app's first import and a schema-heavy module load and parse.
// `bare` skips the app's first import, which the test expects to construct one.

let constructed = 0;
globalThis.Function = new Proxy(Function, {
  construct(target, args) {
    constructed += 1;
    return Reflect.construct(target, args);
  },
});

if (process.argv[2] !== 'bare') await import('@/lib/zod-locale');
const { updateUser } = await import('@app/shared/api/users');
updateUser.body.safeParse({ email: 'a@b.co' });

console.log(JSON.stringify({ constructed }));
