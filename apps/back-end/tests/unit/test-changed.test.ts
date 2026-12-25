/**
 * What `bun run test:changed` picks (`scripts/test-changed.mjs`). A test it
 * wrongly leaves out is found only by the whole run, so what it cannot narrow,
 * or finds no test for, it has to say.
 */
import { expect, test } from 'bun:test';

import { compareCodeUnits } from '@/utils/text';

// Importing it must not run it: its entry point is behind `import.meta.main`.
import { chooseTests, readGraph } from '../../../../scripts/test-changed.mjs';

const SOURCES: Readonly<Record<string, string>> = {
  'packages/shared/src/api/letters.ts': `export const getLetter = endpoint({
  method: 'GET',
  path: '/api/dash/letters/:id',
});
export const listLetters = endpoint({
  method: 'GET',
  path: '/api/dash/letters',
});`,
  'packages/shared/src/words.ts': "export const word = 'x';",
  'apps/back-end/lib/letters.ts': `import type { word } from '@app/shared/words';
export const issue = 1;`,
  'apps/back-end/lib/quiet.ts': 'export const quiet = 1;',
  'apps/back-end/modules/letters.ts': `import { issue } from '@/lib/letters';
import {
  getLetter,
} from '@app/shared/api/letters';`,
  'apps/back-end/modules/letter-list.ts':
    "import { listLetters } from '@app/shared/api/letters';",
  'apps/back-end/modules/index.ts':
    "import './letters';\nimport './letter-list';",
  'apps/back-end/app.ts': "import { all } from '@/modules/index';",
  'apps/back-end/tests/helpers/session.ts': "import { app } from '@/app';",
  'apps/back-end/tests/unit/letters.test.ts':
    "import { issue } from '@/lib/letters';",
  'apps/back-end/tests/unit/words.test.ts':
    "import { word } from '@app/shared/words';",
  'apps/back-end/tests/integration/by-name.test.ts': `import { app } from '@/app';
import { getLetter as get } from '@app/shared/api/letters';`,
  'apps/back-end/tests/integration/by-path.test.ts':
    'call(`/api/dash/letters/${letter.id}`);',
  'apps/back-end/tests/integration/by-list.test.ts':
    "call('/api/dash/letters?page=1');\ncall('/api/dash/letters/export');",
  'apps/back-end/tests/integration/other.test.ts':
    "import { authed } from '../helpers/session';",
  'apps/back-end/scripts/send.ts': 'send();',
  'apps/back-end/tests/integration/send.test.ts':
    "run(path.join(ROOT, 'scripts', 'send.ts'));",
  'apps/back-end/tests/fixtures/_boot-child.ts': 'boot();',
  'apps/back-end/tests/process/boot.test.ts': "run('_boot-child.ts');",
  'scripts/gate.mjs': 'gate();',
  'apps/back-end/tests/unit/gate.test.ts':
    "const GATE = '../../../../scripts/gate.mjs';",
  'apps/front-end/components/letter.tsx':
    "import { word } from '@app/shared/words';",
  'apps/front-end/tests/fixtures/_letter-child.tsx':
    "import { Letter } from '@/components/letter';",
  'apps/front-end/tests/letter.test.ts': "run('_letter-child.tsx');",
};

const pick = (sources: Readonly<Record<string, string>>, changed: string[]) => {
  const graph = readGraph(Object.keys(sources), (file: string) =>
    String(sources[file])
  );
  const { chosen, left, untested } = chooseTests(graph, changed);
  return {
    tests: chosen
      .keys()
      .map((file) => file.replace(/^apps\//, ''))
      .toArray()
      .toSorted(compareCodeUnits),
    left,
    untested,
  };
};
const pickedOf = (...changed: string[]) => pick(SOURCES, changed);

test('a module picks its own unit and whoever calls its endpoints, by name or by path, and none that only loads the application', () => {
  expect(pickedOf('apps/back-end/lib/letters.ts')).toEqual({
    tests: [
      'back-end/tests/integration/by-name.test.ts',
      'back-end/tests/integration/by-path.test.ts',
      'back-end/tests/unit/letters.test.ts',
    ],
    left: [],
    untested: [],
  });
});

test('a path is not taken for another that begins with it', () => {
  expect(pickedOf('apps/back-end/modules/letter-list.ts').tests).toEqual([
    'back-end/tests/integration/by-list.test.ts',
  ]);
});

test('a contract picks the callers of every endpoint it holds', () => {
  expect(pickedOf('packages/shared/src/api/letters.ts').tests).toEqual([
    'back-end/tests/integration/by-list.test.ts',
    'back-end/tests/integration/by-name.test.ts',
    'back-end/tests/integration/by-path.test.ts',
  ]);
});

test('a script picks the test that runs it, in an app or at the root', () => {
  expect(pickedOf('apps/back-end/scripts/send.ts').tests).toEqual([
    'back-end/tests/integration/send.test.ts',
  ]);
  expect(pickedOf('scripts/gate.mjs').tests).toEqual([
    'back-end/tests/unit/gate.test.ts',
  ]);
});

test('shared code reaches both apps, through a child program too, and not by a type alone', () => {
  expect(pickedOf('packages/shared/src/words.ts').tests).toEqual([
    'back-end/tests/unit/words.test.ts',
    'front-end/tests/letter.test.ts',
  ]);
});

test('a changed test runs, and a path that is no source picks nothing', () => {
  expect(
    pickedOf('apps/back-end/tests/integration/other.test.ts', 'docs/a.md')
  ).toEqual({
    tests: ['back-end/tests/integration/other.test.ts'],
    left: [],
    untested: [],
  });
});

test('a file no test reaches is named, beside one that has its tests', () => {
  expect(
    pickedOf('apps/back-end/lib/quiet.ts', 'apps/back-end/lib/letters.ts')
      .untested
  ).toEqual(['apps/back-end/lib/quiet.ts']);
});

test('a file only the process tier reaches is said to be tested there', () => {
  expect(pickedOf('apps/back-end/tests/fixtures/_boot-child.ts')).toEqual({
    tests: [],
    left: [
      'apps/back-end/tests/fixtures/_boot-child.ts: only boot.test.ts, which this does not run',
    ],
    untested: [],
  });
});

test('what most tests rest on is said, with only the nearest chosen', () => {
  const far = Array.from(
    { length: 20 },
    (_, index) => `apps/back-end/tests/unit/far-${index}.test.ts`
  );
  const sources: Record<string, string> = {
    'apps/back-end/lib/core.ts': 'export const core = 1;',
    'apps/back-end/lib/over.ts': "import { core } from './core';",
    'apps/back-end/tests/unit/near.test.ts':
      "import { core } from '@/lib/core';",
    ...Object.fromEntries(
      far.map((file) => [file, "import { over } from '@/lib/over';"])
    ),
  };
  expect(pick(sources, ['apps/back-end/lib/core.ts'])).toEqual({
    tests: ['back-end/tests/unit/near.test.ts'],
    left: ['apps/back-end/lib/core.ts: 21 tests rest on it, 1 chosen'],
    untested: [],
  });
});

test('a file many endpoints rest on follows only those it serves itself', () => {
  const names = Array.from({ length: 21 }, (_, index) => `get${index}`);
  const sources: Record<string, string> = {
    'packages/shared/src/api/all.ts': names
      .map(
        (name) =>
          `export const ${name} = endpoint({\n  path: '/api/${name}',\n});`
      )
      .join('\n'),
    'apps/back-end/lib/core.ts':
      "import { get0 } from '@app/shared/api/all';\nexport const core = 1;",
    'apps/back-end/modules/every.ts': `import { core } from '@/lib/core';
import { ${names.join(', ')} } from '@app/shared/api/all';`,
    ...Object.fromEntries(
      names.map((name) => [
        `apps/back-end/tests/integration/${name}.test.ts`,
        `call('/api/${name}');`,
      ])
    ),
  };
  expect(pick(sources, ['apps/back-end/lib/core.ts'])).toEqual({
    tests: ['back-end/tests/integration/get0.test.ts'],
    left: ['apps/back-end/lib/core.ts: 21 endpoints rest on it'],
    untested: [],
  });
});
