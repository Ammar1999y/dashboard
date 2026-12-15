import { describe, expect, test } from 'bun:test';

import { HTTP_STATUS } from '@app/shared/http-status';
import { MSG_UPDATED } from '@app/shared/messages/common';

import { call, messageOf, signIn, store, useMockApi } from './mocks-harness';

useMockApi();

describe('settings', () => {
  test('an upsert answers 200 whether or not a row existed', async () => {
    await signIn('admin@gmail.com');
    store.settings.set(null);
    const body = {
      siteTitle: 'الموقع',
      siteDescription: '',
      footerDescription: '',
      copyrightText: '',
      primaryColor: '',
      fonts: null,
      socialAccounts: [],
      contactInfo: [],
      navLinks: [],
    };
    for (let i = 0; i < 2; i += 1) {
      const answer = await call('POST', '/api/dash/settings', body);
      expect(answer.status).toBe(HTTP_STATUS.OK);
      expect(messageOf(answer)).toBe(MSG_UPDATED);
    }
  });
});
