import { useRouter } from 'next/router';
import { useEffect } from 'react';

import { useFormState } from 'react-hook-form';
import { create } from 'zustand';
import { MSG_UNSAVED_LEAVE } from '@/constants/messages';

import { askToLeave, guardRouteChanges } from '@/hooks/use-leave-guard';

// One form at a time, like the stores in `@/components/form/store`.
const useLeavingStore = create<{ isLeaving: boolean }>(() => ({
  isLeaving: false,
}));

/** Before a form is left on purpose, saved or cancelled, so nothing asks. */
export const leaveForm = () => useLeavingStore.setState({ isLeaving: true });

/** Asks before a form with something typed in it is left. */
export function UnsavedGuard() {
  const { events } = useRouter();
  const { isDirty } = useFormState();
  const isLeaving = useLeavingStore((s) => s.isLeaving);

  useEffect(() => () => useLeavingStore.setState({ isLeaving: false }), []);
  useEffect(() => {
    if (!isDirty || isLeaving) return;
    // Read again: the route changes before `leaveForm` has rendered.
    return guardRouteChanges(
      events,
      () =>
        useLeavingStore.getState().isLeaving || askToLeave(MSG_UNSAVED_LEAVE)
    );
  }, [events, isDirty, isLeaving]);

  return null;
}
