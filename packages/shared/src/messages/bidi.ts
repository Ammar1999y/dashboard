/** Plain-text messages cannot use `<bdi>` to keep an interpolated value in its own direction. */
const FIRST_STRONG_ISOLATE = '\u{2068}';
const POP_DIRECTIONAL_ISOLATE = '\u{2069}';

export const isolate = (text: string) =>
  `${FIRST_STRONG_ISOLATE}${text}${POP_DIRECTIONAL_ISOLATE}`;
