import type { RowConfirmRequest } from './row-confirm';

import { memo, useCallback } from 'react';

import { toast } from 'sonner';
import { MSG_CANCEL } from '@/constants/messages';

import { useAsyncAction } from '@/hooks/use-async-action';
import { useHeldWhileClosed } from '@/hooks/use-held-while-closed';
import { Button } from '@/components/ui/button';
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { StoreDialog } from '@/components/dialogs/store-dialog';

import { rowConfirmDialog } from './row-confirm';

const write = async (request: RowConfirmRequest) => {
  const result = await request.run();
  if (result?.message) toast.success(result.message);
};

const keepOpen = (event: Event) => event.preventDefault();

/**
 * The one confirmation of every table row's actions, mounted once with the
 * app's dialogs. A refusal is toasted and the question stays open for another
 * try; a write that committed and only failed to refresh the view closes it,
 * since asking again would apply it twice. It cannot be dismissed while the
 * write runs, the re-authentication prompt that may interrupt it included:
 * that dialog takes focus, which would otherwise read as a click outside.
 */
const RowConfirmDialog = memo(() => {
  const request = rowConfirmDialog.usePayload();
  const open = rowConfirmDialog.useIsOpen();
  const { pending: running, run } = useAsyncAction(write);
  // A write that worked closes the dialog; it fades out as it was, not idle.
  const pending = useHeldWhileClosed(running, open);

  const confirm = useCallback(async () => {
    const current = rowConfirmDialog.getPayload();
    if (!current || !(await run(current))) return;
    // Closed and opened again for another request meanwhile: that one is not done.
    if (rowConfirmDialog.getPayload() === current) rowConfirmDialog.close();
  }, [run]);

  return (
    <StoreDialog
      dialog={rowConfirmDialog}
      className='sm:max-w-md'
      onEscapeKeyDown={pending ? keepOpen : undefined}
      onInteractOutside={pending ? keepOpen : undefined}
    >
      {request && (
        <>
          <DialogHeader>
            <DialogTitle>{request.title}</DialogTitle>
            <DialogDescription>{request.description}</DialogDescription>
          </DialogHeader>
          <DialogFooter className='flex-row justify-end'>
            <Button
              variant='ghost'
              onClick={rowConfirmDialog.close}
              disabled={pending}
            >
              {MSG_CANCEL}
            </Button>
            <Button
              variant={request.destructive ? 'destructive' : 'default'}
              onClick={confirm}
              disabled={pending}
            >
              {pending ? request.pendingLabel : request.confirmLabel}
            </Button>
          </DialogFooter>
        </>
      )}
    </StoreDialog>
  );
});

RowConfirmDialog.displayName = 'RowConfirmDialog';

export default RowConfirmDialog;
