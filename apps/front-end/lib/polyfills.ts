/**
 * What the editor's libraries call that Chrome 88 and Safari 15 lack and Next's
 * own polyfills (`Array#at`, `Object.hasOwn`, `URL.canParse`) leave out: Plate
 * calls `String#at` while its modules load, and its media upload, its markdown
 * parser and slate-dom call `findLast`/`findLastIndex`. Imported first in
 * `pages/_app.tsx`, before any page module evaluates.
 */
import 'core-js/es/string/at';
import 'core-js/es/array/find-last';
import 'core-js/es/array/find-last-index';
