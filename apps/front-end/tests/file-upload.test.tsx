import { describe, expect, test } from 'bun:test';

import { renderToStaticMarkup } from 'react-dom/server';
import { MSG_NO_FILES_ATTACHED } from '@/constants/messages';

const { FileUpload } = await import('@/components/shared/file-upload');

const BROWSE = 'اضغط للاستعراض';
const file = { id: 'a', file: new File(['x'], 'a.pdf') };

describe('a read-only upload field', () => {
  test('says it holds nothing, and offers no way to add', () => {
    const markup = renderToStaticMarkup(<FileUpload disabled />);
    expect(markup).toContain(MSG_NO_FILES_ATTACHED);
    expect(markup).not.toContain(BROWSE);
    expect(markup).not.toContain('اسحب وأفلت');
  });

  test('holding files, shows them without the drop area', () => {
    const markup = renderToStaticMarkup(
      <FileUpload disabled initialFiles={[file]} />
    );
    expect(markup).toContain('a.pdf');
    expect(markup).not.toContain(MSG_NO_FILES_ATTACHED);
    expect(markup).not.toContain(BROWSE);
  });

  test('shows a file’s actions where nothing hovers, instead of leaving them unseen under the thumb', () => {
    const markup = renderToStaticMarkup(<FileUpload initialFiles={[file]} />);
    const [actions] = markup.match(/<div class="[^"]*opacity-0[^"]*"/) ?? [];
    expect(actions).toContain('touch:opacity-100');
  });

  test('editable, invites a drop or a click', () => {
    const markup = renderToStaticMarkup(<FileUpload />);
    expect(markup).toContain(BROWSE);
    expect(markup).not.toContain(MSG_NO_FILES_ATTACHED);
  });
});
