import { randomBytes } from 'node:crypto';

import { OTP_CHANNELS, TWO_FACTOR_METHODS } from '@app/shared/validation/enums';
import { OAUTH_PROVIDERS } from '@app/shared/validation/oauth';

const secret = () => randomBytes(32).toString('base64url');
const keyring = () =>
  JSON.stringify({ snapshot: { generation: 1, secret: secret() } });
const every = (values: readonly string[]) => values.join(',');

/**
 * Production's required set plus every provider credential the enabled
 * channels demand; a variable production starts requiring fails the child
 * by name. The OpenAPI snapshot and route compiler both evaluate the application.
 * Neither should read a deployment secret or depend on local feature flags.
 */
export function buildEnv(
  sqliteDir: string,
  mode: 'production' | 'development'
): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '',
    ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }),
    ...(process.env.TEMP && { TEMP: process.env.TEMP }),
    ...(process.env.TMP && { TMP: process.env.TMP }),
    NODE_ENV: mode,
    PUBLIC_URL: 'https://app.example.invalid',
    DATABASE_URL: 'postgres://unused:unused@127.0.0.1:1/unused',
    SQLITE_DIR: sqliteDir,
    BETTER_AUTH_SECRET: secret(),
    PASSWORD_PEPPER_ACTIVE_ID: 'snapshot',
    PASSWORD_PEPPER_KEYRING: keyring(),
    OTP_HMAC_ACTIVE_ID: 'snapshot',
    OTP_HMAC_KEYRING: keyring(),
    TURNSTILE_SECRET_KEY: secret(),
    SQLITE_MAINTENANCE_TOKEN: secret(),
    OPERATIONS_MONITOR: 'on',
    NEXT_PUBLIC_ENABLED_OTP_CHANNELS: every(OTP_CHANNELS),
    NEXT_PUBLIC_ENABLED_2FA_METHODS: every(TWO_FACTOR_METHODS),
    NEXT_PUBLIC_ENABLED_2FA_OTP_CHANNELS: every(OTP_CHANNELS),
    ENABLED_OAUTH_PROVIDERS: every(OAUTH_PROVIDERS),
    GOOGLE_CLIENT_ID: 'snapshot.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: secret(),
    SMTP_USER: 'snapshot@example.invalid',
    SMTP_PASS: secret(),
    DEEWAN_SMS_TOKEN: secret(),
    DEEWAN_SENDER_NAME: 'snapshot',
    WHATSAPP_API_KEY: secret(),
    R2_ACCOUNT_ID: 'snapshot',
    R2_ACCESS_KEY_ID: secret(),
    R2_SECRET_ACCESS_KEY: secret(),
    R2_PUBLIC_BUCKET: 'snapshot-public',
    R2_PRIVATE_BUCKET: 'snapshot-private',
    R2_PUBLIC_URL: 'https://media.example.invalid',
    CLOUDFLARE_ZONE_ID: 'snapshot',
    CLOUDFLARE_CACHE_PURGE_TOKEN: secret(),
  };
}
