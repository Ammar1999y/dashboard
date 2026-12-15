import { memo, useCallback, useState } from 'react';

import { Button } from '@/components/ui/button';

interface PasteSample {
  label: string;
  html: string;
  /** Word puts RTF beside the HTML, which sends a paste through its cleaner. */
  rtf?: string;
}

// Formulas, which old engines give no `style` or `dataset`: what
// `patches/platejs-README.md` fixed, to retry with a real clipboard.
const SAMPLES: readonly PasteSample[] = [
  {
    label: 'Formula in a sentence',
    html: '<p>a <math><mi>x</mi><mo>=</mo><mn>2</mn></math> b</p>',
  },
  {
    label: 'Wikipedia formula',
    html: '<p>The <span class="mwe-math-element"><span class="mwe-math-mathml-inline" style="display: none;"><math alttext="x^2"><semantics><mrow><msup><mi>x</mi><mn>2</mn></msup></mrow><annotation encoding="application/x-tex">x^2</annotation></semantics></math></span><img alt="x^2" src="/og.png"></span> term</p>',
  },
  {
    label: 'Word formula',
    html: '<p class="MsoNormal">before <math><mi style="color:red">x</mi></math> after</p>',
    rtf: String.raw`{\rtf1\ansi before x after}`,
  },
  {
    label: 'Formula with Plate classes',
    html: '<p><math class="slate-p slate-color slate-list"><mi>x</mi></math></p>',
  },
];

const toText = (html: string) =>
  new DOMParser().parseFromString(html, 'text/html').body.textContent ?? '';

/**
 * Puts `sample` on the clipboard as a copy from another page would. Through a
 * `copy` event, not `navigator.clipboard.write`, which cannot write RTF.
 */
function copySample(sample: PasteSample): boolean {
  const onCopy = (event: ClipboardEvent) => {
    event.clipboardData?.setData('text/html', sample.html);
    event.clipboardData?.setData('text/plain', toText(sample.html));
    if (sample.rtf) event.clipboardData?.setData('text/rtf', sample.rtf);
    event.preventDefault();
  };
  document.addEventListener('copy', onCopy);
  try {
    return document.execCommand('copy');
  } finally {
    document.removeEventListener('copy', onCopy);
  }
}

const SampleButton = memo(({ sample }: { sample: PasteSample }) => {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const handleClick = useCallback(
    () => setState(copySample(sample) ? 'copied' : 'failed'),
    [sample]
  );
  return (
    <Button size='sm' variant='outline' onClick={handleClick}>
      {sample.label}
      {state === 'copied' && ' ✓'}
      {state === 'failed' && ' (copy refused)'}
    </Button>
  );
});
SampleButton.displayName = 'SampleButton';

export const PasteSamples = memo(() => (
  <section className='space-y-2'>
    <h2 className='font-semibold'>Paste samples</h2>
    <p className='text-sm text-muted-foreground'>
      Copy one, then paste it into the editor with Ctrl+V.
    </p>
    <div className='flex flex-wrap gap-2'>
      {SAMPLES.map((sample) => (
        <SampleButton key={sample.label} sample={sample} />
      ))}
    </div>
  </section>
));
PasteSamples.displayName = 'PasteSamples';
