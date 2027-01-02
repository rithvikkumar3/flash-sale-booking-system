import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Env } from '../../config/env.js';
import type { AuthService } from '../../services/auth.service.js';
import { UnauthorizedError } from '../errors.js';
import { createAuthenticateHook } from '../plugins/auth.js';
import type { RateLimiter } from '../plugins/rate-limit.js';

export const REFRESH_COOKIE_NAME = 'refresh_token';

const credentialsSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(128),
});

const publicUserSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  role: z.enum(['user', 'admin']),
  createdAt: z.string(),
});

const authResponseSchema = z.object({
  user: publicUserSchema,
  accessToken: z.string(),
});

export function registerAuthRoutes(
  app: FastifyInstance,
  authService: AuthService,
  env: Env,
  rateLimiter?: RateLimiter,
): void {
  const typed = app.withTypeProvider<ZodTypeProvider>();
  const authenticate = createAuthenticateHook(env);
  const authRatePre = (key: string) => (rateLimiter ? [rateLimiter.authPreHandler(key)] : []);

  function setRefreshCookie(
    reply: {
      setCookie: (
        name: string,
        value: string,
        opts: {
          httpOnly: boolean;
          secure: boolean;
          sameSite: 'lax';
          path: string;
          maxAge: number;
        },
      ) => unknown;
    },
    token: string,
    maxAgeSeconds: number,
  ): void {
    reply.setCookie(REFRESH_COOKIE_NAME, token, {
      httpOnly: true,
      secure: env.COOKIE_SECURE,
      sameSite: 'lax',
      path: '/auth',
      maxAge: maxAgeSeconds,
    });
  }

  typed.post(
    '/auth/signup',
    {
      preHandler: authRatePre('signup'),
      schema: {
        body: credentialsSchema,
        response: {
          201: authResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const result = await authService.signup(request.body.email, request.body.password);
      setRefreshCookie(reply, result.refreshToken, result.refreshTtlSeconds);
      return reply.code(201).send({
        user: result.user,
        accessToken: result.accessToken,
      });
    },
  );

  typed.post(
    '/auth/login',
    {
      preHandler: authRatePre('login'),
      schema: {
        body: credentialsSchema,
        response: {
          200: authResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const result = await authService.login(request.body.email, request.body.password);
      setRefreshCookie(reply, result.refreshToken, result.refreshTtlSeconds);
      return reply.code(200).send({
        user: result.user,
        accessToken: result.accessToken,
      });
    },
  );

  typed.post(
    '/auth/refresh',
    {
      preHandler: authRatePre('refresh'),
      schema: {
        response: {
          200: authResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const rawToken = request.cookies[REFRESH_COOKIE_NAME];
      if (!rawToken) {
        throw new UnauthorizedError('Missing refresh token cookie', 'MISSING_REFRESH_TOKEN');
      }
      const result = await authService.refresh(rawToken);
      setRefreshCookie(reply, result.refreshToken, result.refreshTtlSeconds);
      return reply.code(200).send({
        user: result.user,
        accessToken: result.accessToken,
      });
    },
  );

  typed.post('/auth/logout', async (request, reply) => {
    const rawToken = request.cookies[REFRESH_COOKIE_NAME];
    await authService.logout(rawToken);
    reply.clearCookie(REFRESH_COOKIE_NAME, {
      httpOnly: true,
      secure: env.COOKIE_SECURE,
      sameSite: 'lax',
      path: '/auth',
    });
    return reply.code(204).send();
  });

  typed.get(
    '/auth/me',
    {
      preHandler: [authenticate],
      schema: {
        response: {
          200: z.object({ user: publicUserSchema }),
        },
      },
    },
    async (request) => {
      const user = await authService.getMe(request.authUser!.id);
      return { user };
    },
  );
}
