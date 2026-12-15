import { afterAll, beforeAll, describe, expect, test } from 'bun:test';

import * as React from 'react';

import { installHistory } from './browser-history';
import { nextState, ORIGIN } from './next-router';

const { backupCodesDialog, otpDialog, passkeyDialog, totpDialog } =
  await import('@/components/dash/account/dialogs');
const { rowConfirmDialog } =
  await import('@/components/dash/shared/row-confirm');
const { imageZoomDialog } =
  await import('@/components/dialogs/image-zoom/store');
const media = await import('@/components/dash/media/dialogs');
const { askForFoldersOnly } = await import('@/components/dash/media/ask');
const { enterSession } = await import('@/lib/auth/session-scope');
const { closeAllDialogs, createDialog, syncDialogsWithUrl } =
  await import('@/lib/dialogs');

const internals = Reflect.get(
  React,
  '__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE'
) as { H: unknown };

/** What a component calling `dialog.usePayload()` would render now. */
function shown(dialog: { usePayload: () => unknown }): unknown {
  const previous = internals.H;
  internals.H = {
    useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) =>
      snapshot(),
    useCallback: (callback: unknown) => callback,
    useDebugValue: () => undefined,
  };
  try {
    return dialog.usePayload();
  } finally {
    internals.H = previous;
  }
}

let browser: ReturnType<typeof installHistory>;
beforeAll(() => {
  browser = installHistory(`${ORIGIN}/dash`, nextState('k0', '/dash'));
  addEventListener('popstate', syncDialogsWithUrl);
});
afterAll(() => {
  removeEventListener('popstate', syncDialogsWithUrl);
  browser.uninstall();
});

let accounts = 0;
const signIn = () => {
  accounts += 1;
  enterSession(`dialog-user session-${accounts}`);
};

describe('reset', () => {
  test('drops what close keeps for the exit animation', () => {
    const dialog = createDialog<{ secret: string }>();
    dialog.open({ secret: 'a' });
    dialog.close();
    expect(dialog.getPayload()).toBeNull();
    expect(shown(dialog)).toEqual({ secret: 'a' });

    dialog.open({ secret: 'b' });
    dialog.reset();
    expect(dialog.getPayload()).toBeNull();
    expect(shown(dialog)).toBeNull();
  });
});

describe('leaving a sign-in', () => {
  test('forgets the account dialogs, secrets included, open or closing', () => {
    signIn();
    totpDialog.open({ totpURI: 'otpauth://totp/a?secret=AAAA' });
    backupCodesDialog.open({ codes: ['code-1', 'code-2'], setId: 'set' });
    backupCodesDialog.close();
    otpDialog.open({ kind: 'email' });
    passkeyDialog.open();

    signIn();

    for (const dialog of [totpDialog, backupCodesDialog, otpDialog]) {
      expect(dialog.getPayload()).toBeNull();
      expect(shown(dialog)).toBeNull();
    }
    expect(passkeyDialog.getPayload()).toBeNull();
  });

  test('takes the last sign-in’s row question and zoomed image away', async () => {
    signIn();
    rowConfirmDialog.open({
      title: 't',
      description: 'd',
      confirmLabel: 'c',
      pendingLabel: 'p',
      run: () => Promise.resolve(),
    });
    imageZoomDialog.open({ id: 'image', file: new File(['x'], 'a.png') });
    expect(location.search).toBe('?module=image-zoom');

    enterSession(null);
    await browser.settle();

    expect(shown(rowConfirmDialog)).toBeNull();
    expect(shown(imageZoomDialog)).toBeNull();
    // Closed as a dialog closes: its entry is gone, not left to reopen it.
    expect(location.search).toBe('');
    expect(browser.index()).toBe(0);
  });

  test('entering a sign-in from signed out leaves what is open', () => {
    enterSession(null);
    totpDialog.open({ totpURI: 'otpauth://totp/b?secret=BBBB' });
    signIn();
    expect(totpDialog.getPayload()).not.toBeNull();
    totpDialog.reset();
  });
});

describe('the media library’s disposal', () => {
  test('answers an open question no and forgets every dialog', () => {
    const answers: boolean[] = [];
    media.askDialog.open({
      title: 't',
      message: 'm',
      confirmLabel: 'c',
      answer: (confirmed) => answers.push(confirmed),
    });
    media.folderPickerDialog.open({ onPick: () => undefined });
    media.confirmDialog.open({
      title: 't',
      description: 'd',
      confirmLabel: 'c',
      pendingLabel: 'p',
      run: () => Promise.resolve({ message: 'm' }),
    });

    media.resetMediaDialogs();

    expect(answers).toEqual([false]);
    for (const dialog of [
      media.askDialog,
      media.folderPickerDialog,
      media.confirmDialog,
    ]) {
      expect(dialog.getPayload()).toBeNull();
      expect(shown(dialog)).toBeNull();
    }
  });
});

describe('a question someone awaits', () => {
  test('a page change closing it first still answers no', async () => {
    const answer = askForFoldersOnly(1, 1);

    closeAllDialogs();
    media.resetMediaDialogs();

    expect(await answer).toBe(false);
  });

  test('another question opened over it answers it no', async () => {
    const first = askForFoldersOnly(1, 1);
    const second = askForFoldersOnly(2, 2);

    expect(await first).toBe(false);
    media.askDialog.getPayload()?.answer(true);
    media.askDialog.close();
    expect(await second).toBe(true);
  });
});
