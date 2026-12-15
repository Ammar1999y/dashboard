// Run by `tests/mocks-storage.test.ts` in a process of its own: `mocks/lib/db.ts`
// reads `localStorage` once, when it loads. Starts from the JSON entries in
// `MOCK_STORAGE` and prints what the mocks left there.

class MemoryStorage implements Storage {
  readonly #items: Map<string, string>;

  constructor(entries: Record<string, string>) {
    this.#items = new Map(Object.entries(entries));
  }

  get length() {
    return this.#items.size;
  }

  key(index: number) {
    return [...this.#items.keys()][index] ?? null;
  }

  getItem(key: string) {
    return this.#items.get(key) ?? null;
  }

  setItem(key: string, value: string) {
    this.#items.set(key, String(value));
  }

  removeItem(key: string) {
    this.#items.delete(key);
  }

  clear() {
    this.#items.clear();
  }

  toJSON() {
    return Object.fromEntries(this.#items);
  }
}

const entries: unknown = JSON.parse(process.env.MOCK_STORAGE ?? '{}');
if (typeof entries !== 'object' || entries === null)
  throw new Error('MOCK_STORAGE is not an object');
const storage = new MemoryStorage(
  Object.fromEntries(
    Object.entries(entries).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string'
    )
  )
);
Object.defineProperty(globalThis, 'localStorage', { value: storage });
process.env.NEXT_PUBLIC_API_MOCKING = 'enabled';

const store = await import('@/mocks/store');
const settings = store.settings.get();
const ids = [
  ...store.users.all(),
  ...store.roles.all(),
  ...store.folders.all(),
  ...store.mediaFiles.all(),
  ...(settings ? [settings] : []),
].map(({ id }) => id);

console.log(
  JSON.stringify({
    storage,
    settings: settings && {
      id: settings.id,
      createdAt: settings.createdAt,
      updatedAt: settings.updatedAt,
    },
    ids,
  })
);
