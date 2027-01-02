import nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';
import type { Env } from '../../config/env.js';
import type { EmailProvider, SendEmailInput, SendEmailResult } from './types.js';

export class SmtpEmailProvider implements EmailProvider {
  private readonly transporter: Transporter;
  private readonly from: string;

  constructor(env: Env) {
    this.from = env.EMAIL_FROM;
    this.transporter = nodemailer.createTransport({
      host: env.SMTP_HOST!,
      port: env.SMTP_PORT!,
      secure: false,
    });
  }

  async send(input: SendEmailInput): Promise<SendEmailResult> {
    const info = (await this.transporter.sendMail({
      from: this.from,
      to: input.to,
      subject: input.subject,
      text: input.text,
      html: input.html,
      headers: {
        'X-Idempotency-Key': input.idempotencyKey,
      },
    })) as { messageId?: string };

    return info.messageId ? { providerMessageId: info.messageId } : {};
  }

  close(): Promise<void> {
    this.transporter.close();
    return Promise.resolve();
  }
}
