import { memo } from 'react';

import RowConfirmDialog from '@/components/dash/shared/row-confirm-dialog';
import { ThemeCustomizer } from '@/components/theme-customizer';

import ImageZoomDialog from './image-zoom';
import ReauthDialog from './reauth';
import DialogUrlSync from './url-sync';

const GlobalDialogs = memo(() => {
  return (
    <>
      <DialogUrlSync />
      <ThemeCustomizer />
      <ImageZoomDialog />
      <ReauthDialog />
      <RowConfirmDialog />
    </>
  );
});

GlobalDialogs.displayName = 'GlobalDialogs';

export default GlobalDialogs;
