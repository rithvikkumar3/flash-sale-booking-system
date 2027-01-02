import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Env } from '../../config/env.js';
import { ForbiddenError, UnauthorizedError } from '../errors.js';
import { verifyAccessToken, type UserRole } from '../../services/auth.service.js';

export interface AuthUser {
  id: string;
  role: UserRole;
}

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: AuthUser;
  }
}

export function createAuthenticateHook(env: Env) {
  return async function authenticate(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const authHeader = request.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedError('Missing Bearer access token');
    }
    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      throw new UnauthorizedError('Missing Bearer access token');
    }
    const claims = await verifyAccessToken(token, env);
    request.authUser = {
      id: claims.sub,
      role: claims.role,
    };
  };
}

export function requireRole(role: UserRole) {
  return function checkRole(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    if (!request.authUser) {
      return Promise.reject(new UnauthorizedError('Authentication required'));
    }
    if (request.authUser.role !== role) {
      return Promise.reject(new ForbiddenError(`Requires ${role} role`));
    }
    return Promise.resolve();
  };
}
