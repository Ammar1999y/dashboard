import { memo } from 'react';

import { APP_NAME } from '@/constants';
import { createDialog, DIALOG_URL_IDS } from '@/lib/dialogs';

import { DialogTitle } from '@/components/ui/dialog';
import { ScrollArea } from '@/components/ui/scroll-area';
import { NavVertical } from '@/components/dash/nav';
import { DialogCloseButton } from '@/components/dialogs/dialog-close-button';
import { DialogToggle } from '@/components/dialogs/dialog-toggle';
import { StoreDialog } from '@/components/dialogs/store-dialog';
import Menu from '@/components/icons/menu';

import Logo from './logo';
import { useDashboardNav } from './use-dashboard-nav';

const mobileMenuDialog = createDialog({
  urlId: DIALOG_URL_IDS.mobileMenu,
  restoreFromUrl: true,
});

// Its own component, so the grants it reads re-render the list, not the dialog.
const MobileNav = memo(() => <NavVertical data={useDashboardNav()} />);
MobileNav.displayName = 'MobileNav';

export const MobileMenu = memo(() => (
  <>
    <DialogToggle
      dialog={mobileMenuDialog}
      variant='ghost'
      size='icon'
      aria-label='القائمة'
    >
      <Menu className='size-6' />
    </DialogToggle>
    <StoreDialog
      dialog={mobileMenuDialog}
      modal={false}
      side='right'
      className='w-72 px-2'
    >
      <div className='flex h-[--layout-header-height] items-center gap-4 pb-4 pe-2 ps-6 pt-[--layout-header-padding-top]'>
        <Logo className='h-full max-w-12' />
        <DialogTitle className='text-xl font-bold'>{APP_NAME}</DialogTitle>
        <div className='flex flex-1'>
          <DialogCloseButton className='ms-auto' />
        </div>
      </div>
      <ScrollArea className='h-full'>
        <MobileNav />
      </ScrollArea>
    </StoreDialog>
  </>
));
MobileMenu.displayName = 'MobileMenu';
