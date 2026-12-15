import { describe, expect, test } from 'bun:test';

import {
  checkPasswordRules,
  PASSWORD_RULES,
  passwordSchema,
} from '@app/shared/validation/rules';

const cp = String.fromCodePoint;

describe('the strength meter reads the policy the server applies', () => {
  test.each([
    ['fullwidth capital folded by NFKC', `${cp(0xff_21)}bc1!xyz`],
    ['Kelvin sign folded by NFKC', `${cp(0x21_2a)}a1!aaaa`],
    ['ligature expanding past the floor', `${cp(0xfb_01)}A1!aaa`],
    ['one over the ceiling', `Aa1!${'a'.repeat(125)}`],
    ['at the ceiling', `Aa1!${'a'.repeat(124)}`],
    ['astral characters counted once', `Aa1!${cp(0x1_f6_00).repeat(124)}`],
    ['line feed', 'Aa1!\naaaa'],
    ['carriage return', 'Aa1!\raaaa'],
    ['line separator', `Aa1!aaa${cp(0x20_28)}`],
    ['paragraph separator', `Aa1!aaa${cp(0x20_29)}`],
    ['no digit', 'Aaa!aaaa'],
    ['no symbol', 'Aa1aaaaa'],
    ['too short', 'Aa1!aaa'],
    ['valid', 'Aa1!aaaa'],
  ])('%s', (_, password) => {
    const rules = checkPasswordRules(password);
    expect(Object.values(rules).every(Boolean)).toBe(
      passwordSchema.safeParse(password).success
    );
  });

  test('every rule is reported', () => {
    expect(Object.keys(checkPasswordRules('')).toSorted()).toEqual(
      [...PASSWORD_RULES].toSorted()
    );
  });
});
