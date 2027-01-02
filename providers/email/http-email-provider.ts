import type { Env } from '../../config/env.js';
import type { EmailProvider, SendEmailInput, SendEmailResult } from './types.js';

export type HttpFetcher = typeof fetch;

export class HttpEmailProvider implements EmailProvider {
  private readonly apiUrl: string;
  private readonly apiKey: string;
  private readonly from: string;
  private readonly fetcher: HttpFetcher;

  constructor(env: Env, fetcher: HttpFetcher = fetch) {
    this.apiUrl = env.EMAIL_API_URL!;
    this.apiKey = env.EMAIL_API_KEY!;
    this.from = env.EMAIL_FROM;
    this.fetcher = fetcher;
  }

  async send(input: SendEmailInput): Promise<SendEmailResult> {
    const res = await this.fetcher(this.apiUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': input.idempotencyKey,
      },
      body: JSON.stringify({
        from: this.from,
        to: [input.to],
        subject: input.subject,
        html: input.html,
        text: input.text,
      }),
    });

    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      throw new Error(`HTTP email provider failed (${res.status}): ${bodyText}`);
    }

    const data = (await res.json().catch(() => ({}))) as { id?: string };
    return data.id ? { providerMessageId: data.id } : {};
  }
}
