import type { FileWithPreview } from '@/components/shared/file-upload';

import { onSessionLeave } from '@/lib/auth/session-scope';
import { createDialog, DIALOG_URL_IDS } from '@/lib/dialogs';

export const imageZoomDialog = createDialog<FileWithPreview>({
  urlId: DIALOG_URL_IDS.imageZoom,
});

// Mounted outside the dashboard, it would go on showing the last sign-in's image.
onSessionLeave(imageZoomDialog.reset);
