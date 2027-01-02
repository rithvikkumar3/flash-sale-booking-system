import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import { verifyPaymentWebhookSignature } from '../../providers/payment/fake-payment-provider.js';
import { computeRequestHash } from '../../services/idempotency.service.js';
import type { PaymentService } from '../../services/payment.service.js';
import { BadRequestError, UnauthorizedError } from '../errors.js';
import { createAuthenticateHook } from '../plugins/auth.js';
import type { RateLimiter } from '../plugins/rate-limit.js';
import { extractIdempotencyKey } from './bookings.js';

const webhookBodySchema = z
  .object({
    providerEventId: z.string().min(1),
    paymentId: z.string().uuid().optional(),
    providerPaymentId: z.string().min(1).optional(),
    eventType: z.string().min(1),
    outcome: z.enum(['SUCCEEDED', 'FAILED']),
    errorMessage: z.string().optional(),
  })
  .refine((v) => Boolean(v.paymentId || v.providerPaymentId), {
    message: 'Either paymentId or providerPaymentId is required',
  });

export function registerPaymentRoutes(
  app: FastifyInstance,
  paymentService: PaymentService,
  env: Env,
  rateLimiter?: RateLimiter,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const authenticate = createAuthenticateHook(env);
  const payPreHandlers = rateLimiter
    ? [authenticate, rateLimiter.bookingPreHandler('pay')]
    : [authenticate];

  typed.post(
    '/bookings/:bookingId/pay',
    {
      preHandler: payPreHandlers,
      schema: {
        params: z.object({ bookingId: z.string().uuid() }),
      },
    },
    async (request, reply) => {
      const idempotencyKey = extractIdempotencyKey(request.headers);
      const requestHash = computeRequestHash({
        method: request.method,
        pathParams: request.params,
        query: request.query as Record<string, unknown>,
        body: request.body ?? null,
      });

      const result = await paymentService.payForBooking({
        userId: request.authUser!.id,
        bookingId: request.params.bookingId,
        idempotencyKey,
        requestHash,
      });

      return reply.code(result.statusCode).send(result.body);
    },
  );

  // Scoped plugin so raw JSON body is preserved for HMAC signature verification
  void app.register((webhookScope, _opts, done) => {
    webhookScope.addContentTypeParser(
      'application/json',
      { parseAs: 'string' },
      (_req, body, parserDone) => {
        parserDone(null, body);
      },
    );

    webhookScope.post('/webhooks/payments', async (request, reply) => {
      const rawBody =
        typeof request.body === 'string' ? request.body : JSON.stringify(request.body ?? '');
      const sigHeader = request.headers['x-payment-signature'];
      const sig = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;

      if (!verifyPaymentWebhookSignature(rawBody, sig, env.PAYMENT_WEBHOOK_SECRET)) {
        throw new UnauthorizedError(
          'Invalid payment webhook signature',
          'INVALID_WEBHOOK_SIGNATURE',
        );
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        throw new BadRequestError('Malformed JSON webhook body', 'INVALID_WEBHOOK_BODY');
      }

      const parsed = webhookBodySchema.safeParse(parsedJson);
      if (!parsed.success) {
        throw new BadRequestError(
          'Invalid payment webhook payload',
          'INVALID_WEBHOOK_BODY',
          parsed.error.issues.map((i) => i.message),
        );
      }

      const res = await paymentService.applyPaymentResult({
        ...(parsed.data.paymentId ? { paymentId: parsed.data.paymentId } : {}),
        ...(parsed.data.providerPaymentId
          ? { providerPaymentId: parsed.data.providerPaymentId }
          : {}),
        outcome: parsed.data.outcome,
        ...(parsed.data.errorMessage ? { errorMessage: parsed.data.errorMessage } : {}),
        webhookEvent: {
          providerEventId: parsed.data.providerEventId,
          eventType: parsed.data.eventType,
          payload: parsedJson,
        },
      });

      return reply.code(200).send({
        received: true,
        duplicate: res.duplicateWebhook,
        paymentStatus: res.paymentStatus,
        bookingStatus: res.bookingStatus,
      });
    });

    done();
  });
}
