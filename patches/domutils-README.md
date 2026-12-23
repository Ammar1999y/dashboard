# domutils@4.1.2

The root `overrides` force `domutils` 4 and `parse5` 8 on `cheerio` 1.0 (through `juice`, the editor's paste path) and `svgo`, whose own ranges still ask for the versions with published advisories (GHSA-42h4-gpjh-8xhf, GHSA-67qx-9g9r-35qr, GHSA-wp8c-jm64-5g84 among them). `domhandler`, `dom-serializer` and `parse5-htmlparser2-tree-adapter` move with them, so one copy of each is installed.

`domutils` 4 dropped the helpers it re-exported from `domhandler` (`isTag` and five more), which `css-select` 5 and `cheerio-select` 2 still call: without them every paste throws `adapter.isTag is not a function`. The patch puts the re-export back. Output is identical to the old set's.

`domutils` is pinned exactly, because an update drops the patch; `apps/front-end/tests/old-engine-patches.test.ts` fails when it does. `scripts/check-overrides.mjs` fails for each override once neither `juice`'s packages nor `svgo`'s ask for the older version; delete the patch and this file with the `domutils` one.
