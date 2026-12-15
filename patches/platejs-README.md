# @platejs/core@53.5.8 and @platejs/basic-nodes@53.0.0

Plate's HTML deserializer treats every DOM element as an HTML element and reads `element.style` and `element.dataset` on it. MathML elements have neither before Chrome 109 (MathML Core added them), so a paste containing `<math>` (Wikipedia articles carry it) threw in Chrome 88–108 and was lost. Found on a real Chromium 88.

What the patches change:

- core, `pluginDeserializeHtml`: an element without `style` matches no plugin. Every rule, query and parser behind it may read `style` or `dataset`, including the `slate-<key>` class rule Plate adds to every plugin, so this is the one boundary for all of them. The element's text is still deserialized.
- core, the reads that run before plugin matching: the `isSlate*` checks, `isHtmlInlineElement`, `inferWhiteSpaceRule`, the text node's `platePreventDeserialization` check, and the Word cleaner's `copyBlockMarksToSpanChild`.
- basic-nodes: the bold, italic, underline and strikethrough queries walk the matched element's descendants, MathML included.

In jsdom, whose MathML has neither property like old Chrome, the patched result equalled a run with both properties supplied for 11 fixtures. The exception is a MathML element carrying a `slate-<key>` class: old engines keep its text instead of matching it.

`apps/front-end/tests/old-engine-patches.test.ts` pastes through `insertData` with the Word plugins and fails if an update drops either patch. Before bumping either package, check its new release for unguarded `.style` or `.dataset` reads on the paste path. Once the oldest supported Chrome is 109 or later, delete both patches and this file.
