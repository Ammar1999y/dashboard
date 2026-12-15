import { fieldDocs } from '../api/field-docs';
import {
  permissionDetailSchema,
  permissionRowsSchema,
  rowActionsSchema,
} from './permissions';

const SNAPSHOT =
  'Read when the list was, and advisory: the write decides again. False on the caller’s own account and own role.';

export const docs = [
  fieldDocs(rowActionsSchema, {
    canEdit: `Whether the caller may edit this user or role: the page’s \`edit\` grant in a scope that reaches it, and every grant its role confers. ${SNAPSHOT}`,
    canDelete: `Whether the caller may delete this user or role, on the same terms with \`delete\`. For a role, users still holding it refuse the delete besides (\`usersCount\`). ${SNAPSHOT}`,
  }),
  fieldDocs(permissionRowsSchema.element, {
    roleName: 'Unique among roles.',
    description: 'Null when the role has none.',
    isActive:
      'Users holding an inactive role cannot sign in; deactivating a role revokes their sessions.',
    usersCount: 'Users holding this role, soft-deleted users excluded.',
  }),
  fieldDocs(permissionDetailSchema, {
    permissions:
      'One entry per dashboard page the role’s matrix lists, a page granting nothing included, holding the actions stored for it: an absent or false action is not granted, and an action the page does not offer is never stored.',
  }),
];
