// How this installation sends mail (invitations, what is due): one mail
// service with a free plan and its key. Kept sealed in the installer's state
// and given to gruitlog-backend as the secret MAIL_CONFIG, right away when it
// is installed, and on every later upload. gruitlog-backend src/mail.ts sends.
import type { Env } from './env';
import { unsealValue, type InstallerState } from './state';

export const MAIL_PROVIDERS = ['brevo', 'resend'] as const;
export interface MailConfig {
  provider: (typeof MAIL_PROVIDERS)[number];
  apiKey: string;
  fromAddress: string;
  fromName?: string;
}

export const mailConfigOf = async (env: Env, state: InstallerState): Promise<MailConfig | null> => (state.mail ? (JSON.parse(await unsealValue(env, state, state.mail)) as MailConfig) : null);

// What the form sent. The key left empty: the one there was, of the same service.
export function readMailConfig(input: Record<string, unknown>, previous: MailConfig | null): MailConfig | 'key' | 'address' {
  const text = (name: string) => (typeof input[name] === 'string' ? (input[name] as string).trim() : '');
  const provider = MAIL_PROVIDERS.find((p) => p === input.provider) ?? 'brevo';
  const apiKey = text('apiKey') || (previous?.provider === provider ? previous.apiKey : '');
  if (!apiKey || /\s/.test(apiKey)) return 'key';
  const fromAddress = text('fromAddress').toLowerCase();
  if (!/^[^@\s,<>"]+@[^@\s,<>"]+\.[^@\s,<>"]+$/.test(fromAddress)) return 'address';
  const fromName = text('fromName').slice(0, 100);
  return { provider, apiKey, fromAddress, ...(fromName ? { fromName } : {}) };
}

// For the page: never the key.
export const mailSummary = (config: MailConfig | null) => (config ? { provider: config.provider, fromAddress: config.fromAddress, fromName: config.fromName ?? '' } : null);
