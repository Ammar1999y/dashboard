import { toast } from 'sonner';
import { CustomError } from '@app/shared/error-class';
import { MSG_GENERIC_ERROR } from '@/constants/messages';
import { SessionChangedError } from '@/lib/auth/session-scope';

/**
 * Only a `CustomError` carries text meant for a user; anything else is a
 * network `TypeError` or a bug, whose message does not belong in a toast.
 */
export function toastError(
  error: unknown,
  {
    fallback = MSG_GENERIC_ERROR,
    toastOptions,
  }: {
    fallback?: string;
    toastOptions?: Parameters<typeof toast.error>[1];
  } = {}
) {
  // Work called off for an account that left: nothing the one now signed in
  // asked for failed.
  if (error instanceof SessionChangedError) return;
  // Nothing in the toast says what went wrong, so the cause goes to the console.
  if (!(error instanceof CustomError)) console.error(error);
  toast.error(errorMessage(error, fallback), toastOptions);
}

export const errorMessage = (
  error: unknown,
  fallback: string = MSG_GENERIC_ERROR
) => (error instanceof CustomError ? error.message : fallback);
