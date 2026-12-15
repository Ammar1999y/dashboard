import { describe, expect, test } from 'bun:test';

import {
  DISPLAY_LOCALE,
  formatDate,
  formatDateTime,
  formatInteger,
  formatLongDate,
  formatMonth,
  formatMonthYear,
  formatRelativeTime,
  tableFormatDate,
} from '@/utils/format';

const ARABIC_INDIC_DIGIT = /[٠-٩۰-۹]/;
const LRM = '‎';

describe('display formatting', () => {
  // The output checks below cannot catch a lost pin on an engine whose bare
  // `ar` is already Latin (this one); the tag itself can.
  test('the locale pins the Gregorian calendar and Latin digits', () => {
    const locale = new Intl.Locale(DISPLAY_LOCALE);
    expect(locale.language).toBe('ar');
    expect(locale.calendar).toBe('gregory');
    expect(locale.numberingSystem).toBe('latn');
  });

  test('a whole number is grouped, and a negative keeps its sign in front in RTL', () => {
    expect(formatInteger(1_234_567)).toBe('1,234,567');
    expect(formatInteger(0)).toBe('0');
    expect(formatInteger(2.6)).toBe('3');
    expect(formatInteger(-1234)).toBe(`${LRM}-1,234`);
  });

  test('the calendar caption is in Latin digits', () => {
    const october = new Date(2026, 9, 15);
    expect(formatMonthYear(october)).toBe('أكتوبر 2026');
    expect(formatMonth(october)).toBe('أكتوبر');
  });

  test('dates and times print Latin digits', () => {
    const day = new Date(2026, 9, 8, 9);
    expect(formatLongDate(day)).toBe('8 أكتوبر 2026');
    expect(formatDate(day)).toMatch(/^08\D+10\D+2026$/);
    // A caller's locale may not pin the digits; the option still does.
    expect(formatDate(day, 'ar-SA')).not.toMatch(ARABIC_INDIC_DIGIT);

    const stamped = formatDateTime('2026-10-08T09:05:00Z');
    expect(stamped).toContain('2026');
    expect(stamped).not.toMatch(ARABIC_INDIC_DIGIT);
    expect(formatDateTime('not a date')).toBeNull();
    expect(formatDateTime(null)).toBeNull();
  });

  test('a relative time is Arabic with Latin digits', () => {
    expect(formatRelativeTime(-5, 'minute')).toBe('قبل 5 دقائق');
    expect(formatRelativeTime(-1, 'day')).toBe('أمس');
  });

  test('a table date is the business-zone calendar day, or a dash', () => {
    expect(tableFormatDate('2026-10-08T12:00:00Z')).toBe('2026-10-08');
    expect(tableFormatDate(null)).toBe('-');
    expect(tableFormatDate('garbage')).toBe('-');
  });
});
