import { describe, expect, test } from 'bun:test';

import { HTTP_STATUS } from '@app/shared/http-status';

// The harness first: it sets the flag `@/lib/env` reads when it loads.
import {
  api,
  call,
  createdId,
  matrix,
  signIn,
  store,
  UPLOAD_PATH,
  useMockApi,
} from './mocks-harness';

useMockApi();

// Each answer below passes the mock wrapper's contract check, which throws on
// a mismatch: these are the 2xx answers no other mock test reaches.
describe('answers the other tests never reach', () => {
  test('a record upload answers a whole MediaFile row', async () => {
    await signIn('admin@gmail.com');
    const body = new FormData();
    body.append(
      'files',
      new File([new Uint8Array(100)], 'شعار.png', { type: 'image/png' })
    );
    const response = await fetch(api(`${UPLOAD_PATH}?resource=users`), {
      method: 'POST',
      body,
    });
    expect(response.status).toBe(HTTP_STATUS.CREATED);
  });

  test('an unpublish answers the file', async () => {
    await signIn('admin@gmail.com');
    const file = store.mediaFiles
      .all()
      .find(
        (row) =>
          row.bucketType === 'public' &&
          !row.transition &&
          row.usages.length === 0 &&
          row.folderId !== null
      );
    if (!file) throw new Error('no seeded public file to unpublish');
    const answer = await call(
      'POST',
      `/api/dash/media/files/${file.id}/unpublish`
    );
    expect(answer.status).toBe(HTTP_STATUS.OK);
  });

  test('a role delete answers no data', async () => {
    await signIn('admin@gmail.com');
    const roleId = createdId(
      await call('POST', '/api/dash/permissions', {
        roleName: 'دور للحذف',
        description: null,
        isActive: true,
        permissions: matrix({ home: ['view'] }),
      })
    );
    const answer = await call('DELETE', `/api/dash/permissions/${roleId}`);
    expect(answer.status).toBe(HTTP_STATUS.OK);
  });

  test('the dev sign-up answers the new id', async () => {
    const answer = await call('POST', '/api/dev/sign-up', {
      name: 'حساب تجريبي',
      email: 'new-dev@gmail.com',
      password: 'Admin@1234',
    });
    expect(answer.status).toBe(HTTP_STATUS.CREATED);
  });

  test('the re-authentication passkey options are whole WebAuthn options', async () => {
    await signIn('user18@gmail.com');
    const answer = await call('POST', '/api/auth/reauth/passkey/options', {});
    expect(answer.status).toBe(HTTP_STATUS.OK);
  });
});

describe('the message-only plugin answers', () => {
  test('hand their message back for the toast', async () => {
    const { QueryClient } = await import('@tanstack/react-query');
    const { acknowledgeBackupCodes, disableTwoFactor, generateBackupCodes } =
      await import('@/lib/account/two-factor');
    await signIn('user7@gmail.com');
    const queryClient = new QueryClient();

    const { setId } = await generateBackupCodes();
    const acknowledged = await acknowledgeBackupCodes(queryClient, setId);
    expect(acknowledged.message).toBeString();
    expect(acknowledged.message).not.toBe('');

    const disabled = await disableTwoFactor(queryClient);
    expect(disabled.message).toBeString();
    expect(disabled.message).not.toBe('');
  });
});
