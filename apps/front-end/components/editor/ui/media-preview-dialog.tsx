'use client';

import {
  PreviewImage,
  useImagePreview,
  useImagePreviewValue,
  useScaleInput,
} from '@platejs/media/react';
import { cva } from 'class-variance-authority';
import { useEditorRef } from 'platejs/react';
import { cn } from '@/lib/utils';

import { Icon } from '@/components/ui/icon';

// eslint-disable-next-line tailwind/fixed-colors -- a scrim over the previewed media, dark in every theme
const buttonVariants = cva('rounded bg-[rgba(0,0,0,0.5)] px-1', {
  defaultVariants: {
    variant: 'default',
  },
  variants: {
    variant: {
      default: 'text-white',
      disabled: 'cursor-not-allowed text-muted-foreground',
    },
  },
});

const SCROLL_SPEED = 4;

export function MediaPreviewDialog() {
  const editor = useEditorRef();
  const isOpen = useImagePreviewValue('isOpen', editor.id);
  const scale = useImagePreviewValue('scale');
  const isEditingScale = useImagePreviewValue('isEditingScale');
  const {
    closeProps,
    currentUrlIndex,
    maskLayerProps,
    nextDisabled,
    nextProps,
    prevDisabled,
    prevProps,
    scaleTextProps,
    zommOutProps,
    zoomInDisabled,
    zoomInProps,
    zoomOutDisabled,
  } = useImagePreview({ scrollSpeed: SCROLL_SPEED });

  return (
    <div
      className={cn(
        'fixed top-0 z-50 h-screen w-screen select-none ltr:right-0 rtl:left-0',
        !isOpen && 'hidden'
      )}
      onContextMenu={(e) => e.stopPropagation()}
      {...maskLayerProps}
    >
      <div className='absolute inset-0 size-full bg-black opacity-30' />
      <div className='absolute inset-0 size-full bg-black opacity-30' />
      <div className='absolute inset-0 flex items-center justify-center'>
        <div className='relative flex max-h-screen w-full items-center'>
          <PreviewImage
            className={cn(
              'mx-auto block max-h-[calc(100vh-4rem)] w-auto object-contain transition-transform'
            )}
          />
          <div
            className='absolute bottom-0 z-40 flex w-fit -translate-x-1/2 justify-center gap-4 p-2 text-center text-white ltr:right-1/2 rtl:left-1/2'
            onClick={(e) => e.stopPropagation()}
          >
            <div className='flex gap-1'>
              <button
                {...prevProps}
                className={cn(
                  buttonVariants({
                    variant: prevDisabled ? 'disabled' : 'default',
                  })
                )}
                type='button'
              >
                <Icon icon='solar:arrow-left-linear' />
              </button>
              {(currentUrlIndex ?? 0) + 1}
              <button
                {...nextProps}
                className={cn(
                  buttonVariants({
                    variant: nextDisabled ? 'disabled' : 'default',
                  })
                )}
                type='button'
              >
                <Icon icon='solar:arrow-right-linear' />
              </button>
            </div>
            <div className='flex'>
              <button
                className={cn(
                  buttonVariants({
                    variant: zoomOutDisabled ? 'disabled' : 'default',
                  })
                )}
                {...zommOutProps}
                type='button'
              >
                <Icon icon='solar:minus-linear' className='size-4' />
              </button>
              <div className='mx-px'>
                {isEditingScale ? (
                  <>
                    <ScaleInput
                      // eslint-disable-next-line tailwind/fixed-colors -- the preview overlay is the same in every theme
                      className='w-10 rounded px-1 text-slate-500 outline'
                    />{' '}
                    <span>%</span>
                  </>
                ) : (
                  <span {...scaleTextProps}>{`${scale * 100}%`}</span>
                )}
              </div>
              <button
                className={cn(
                  buttonVariants({
                    variant: zoomInDisabled ? 'disabled' : 'default',
                  })
                )}
                {...zoomInProps}
                type='button'
              >
                <Icon icon='solar:add-linear' className='size-4' />
              </button>
            </div>
            <button className={cn(buttonVariants())} type='button'>
              <Icon
                icon='solar:download-minimalistic-linear'
                className='size-4'
              />
            </button>
            <button
              {...closeProps}
              className={cn(buttonVariants())}
              type='button'
            >
              <Icon icon='solar:close-linear' className='size-4' />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function ScaleInput(props: React.ComponentProps<'input'>) {
  const { props: scaleInputProps, ref } = useScaleInput();

  return <input {...scaleInputProps} {...props} ref={ref} />;
}
