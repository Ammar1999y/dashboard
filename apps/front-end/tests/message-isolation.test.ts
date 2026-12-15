import { describe, expect, test } from 'bun:test';

import {
  MSG_FILE_INVALID_TYPE,
  MSG_LETTER_SPACING_MIN,
  MSG_MOVED,
  MSG_SVG_CONVERTED,
  MSG_UPLOAD_CONVERTED_WEBP,
} from '@/constants/messages';

const LRM = String.fromCodePoint(0x20_0e);
const FSI = String.fromCodePoint(0x20_68);
const PDI = String.fromCodePoint(0x20_69);

// Without these marks the bidi algorithm reorders the value inside the
// right-to-left sentence: «-10» shows as «10-», «1.png» as «png.1».
describe('a value inside an Arabic message keeps its own order', () => {
  test('a negative number keeps its sign in front', () => {
    expect(MSG_LETTER_SPACING_MIN(-10)).toBe(
      `تباعد الأحرف يجب أن يكون ${LRM}-10 أو أكثر`
    );
  });

  test.each([
    ['no listed formats', []],
    ['listed formats', ['PNG']],
  ] as const)('a rejected filename is isolated with %s', (_label, formats) => {
    const message = MSG_FILE_INVALID_TYPE('1.png', formats);
    expect(message).toContain(`"${FSI}1.png${PDI}"`);
    expect(message.split(FSI)).toHaveLength(2);
    expect(message.split(PDI)).toHaveLength(2);
  });

  test('each size of a before ← after pair is isolated', () => {
    expect(MSG_UPLOAD_CONVERTED_WEBP('1.2 MB', '300 KB')).toEndWith(
      `: ${FSI}1.2 MB${PDI} ← ${FSI}300 KB${PDI}`
    );
  });

  test('a name is isolated inside its quotes', () => {
    expect(MSG_MOVED(1, '1.png')).toContain(`«${FSI}1.png${PDI}»`);
    expect(MSG_SVG_CONVERTED('logo.svg')).toContain(
      `SVG "${FSI}logo.svg${PDI}"`
    );
  });
});
