# mdast-util-gfm-autolink-literal@2.1.2

Its four autolink patterns open with a regex lookbehind, a syntax error in Safari before 16.4. The module reaches the editor bundle through `remark-gfm`, so on Safari 15 the editor chunk failed to parse and the editor never loaded. Found on a real WebKit matching Safari 15.0.

The patch removes each lookbehind. The `mailto:` and `xmpp:` patterns check the same boundary at the start of their replace function: `mdast-util-find-and-replace` retries a rejected match one character later, exactly where a failed lookbehind moved the scan. The URL and email patterns capture the boundary character instead and hand it back as text: checked afterwards, every candidate inside a long run without spaces rescanned the rest of it (64,000 characters took 2 s to import, against 20 ms).

The output is unchanged: the patched and original modules agreed on 300,034 inputs (fixed cases plus random strings, some up to 120 fragments long, built from URL, email, `mailto:`/`xmpp:` and boundary fragments). Downgrading to 2.0.1, which predates the lookbehinds, was the alternative, rejected to stay on the current release.

`apps/front-end/tests/old-engine-patches.test.ts` fails if an update drops the patch, and times two 64,000-character runs that caught that cost. It is not a general bound: upstream has slower inputs of its own, which the patch leaves as they were. Before bumping the package, check whether upstream still uses lookbehind; if not, delete the patch and this file.
