import type {
  sessionsPageSchema,
  userDetailSchema,
  userRowsSchema,
} from '@app/shared/responses/users';
import type * as z from 'zod';

export type SessionsPage = z.output<typeof sessionsPageSchema>;

export type UserSession = SessionsPage['sessions'][number];

export type UserDetail = z.output<typeof userDetailSchema>;

type UserRow = z.output<typeof userRowsSchema>[number];

/**
 * A user as the cache holds it: a list row and a detail share one entity's
 * keys, so what only one of them carries is optional.
 */
export type UserClient = Pick<
  UserDetail,
  | 'id'
  | 'name'
  | 'email'
  | 'isActive'
  | 'roleId'
  | 'role'
  | 'createdAt'
  | 'updatedAt'
> &
  Partial<Omit<UserRow, keyof UserDetail>> &
  Partial<UserDetail>;
