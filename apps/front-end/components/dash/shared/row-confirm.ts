import { onSessionLeave } from '@/lib/auth/session-scope';
import { createDialog } from '@/lib/dialogs';

/** A row's write that asks first: the dialog runs it and stays until it succeeds. */
export interface RowConfirmRequest {
  title: string;
  description: string;
  confirmLabel: string;
  pendingLabel: string;
  /** Styles the confirm button as the destructive one. */
  destructive?: boolean;
  /** Answers the server's message, which is toasted when it sends one. */
  run: () => Promise<void | { message?: string }>;
}

// No `urlId`: it carries a write, which a shared link could not.
export const rowConfirmDialog = createDialog<RowConfirmRequest>();

// Mounted outside the dashboard: the next sign-in must not confirm the last
// one's write.
onSessionLeave(rowConfirmDialog.reset);
