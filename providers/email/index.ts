import type { Env } from '../../config/env.js';
import { HttpEmailProvider } from './http-email-provider.js';
import { SmtpEmailProvider } from './smtp-email-provider.js';
import type { EmailProvider } from './types.js';

export function createEmailProvider(env: Env): EmailProvider {
  switch (env.EMAIL_PROVIDER) {
    case 'smtp':
      return new SmtpEmailProvider(env);
    case 'http':
      return new HttpEmailProvider(env);
  }
}
