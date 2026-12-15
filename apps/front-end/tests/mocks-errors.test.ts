import { describe, expect, test } from 'bun:test';

import { http } from 'msw';
import { problemBody } from '@app/shared/api/wire';
import { HTTP_STATUS } from '@app/shared/http-status';
import { MSG_FETCH_ERROR } from '@app/shared/messages/common';

import {
  api,
  call,
  server,
  signIn,
  store,
  UPLOAD_PATH,
  useMockApi,
  withApiErrors,
} from './mocks-harness';

useMockApi();

const failure = (message: string) =>
  problemBody(HTTP_STATUS.INTERNAL_ERROR, message);

describe('a handler that throws', () => {
  test('answers a problem, not MSW’s error dump', async () => {
    server.use(
      withApiErrors(
        http.get(api('/api/dash/boom'), () => {
          throw new Error('boom');
        })
      )
    );
    await signIn('admin@gmail.com');
    const answer = await call('GET', '/api/dash/boom');
    expect(answer.status).toBe(HTTP_STATUS.INTERNAL_ERROR);
    expect(answer.json).toEqual(failure(MSG_FETCH_ERROR));
  });

  test('is answered by the registration wrapper in a module that has none', async () => {
    await signIn('admin@gmail.com');
    const { find } = store.roles;
    store.roles.find = () => {
      throw new Error('storage gone');
    };
    try {
      const answer = await call('GET', '/api/dash/users');
      expect(answer.status).toBe(HTTP_STATUS.INTERNAL_ERROR);
      expect(answer.json).toEqual(failure(MSG_FETCH_ERROR));
    } finally {
      store.roles.find = find;
    }
  });

  test('is answered as a problem by the upload handler too', async () => {
    await signIn('admin@gmail.com');
    const { get } = store.session;
    store.session.get = () => {
      throw new Error('storage gone');
    };
    try {
      const answer = await call('POST', `${UPLOAD_PATH}?resource=users`, {});
      expect(answer.status).toBe(HTTP_STATUS.INTERNAL_ERROR);
      expect(answer.json).toMatchObject({
        type: 'about:blank',
        status: HTTP_STATUS.INTERNAL_ERROR,
      });
    } finally {
      store.session.get = get;
    }
  });
});
