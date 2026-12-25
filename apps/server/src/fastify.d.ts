/// <reference types="@fastify/cookie" />
/// <reference types="@fastify/multipart" />
import type { AppContext } from './context.ts';
import type { User } from './db/schema/index.ts';

export interface AuthState {
  user: User;
  sessionId: string;
  token: string;
  /** How the session token arrived; only cookie sessions need CSRF protection. */
  via: 'cookie' | 'bearer';
}

declare module 'fastify' {
  interface FastifyInstance {
    ctx: AppContext;
  }

  interface FastifyRequest {
    auth: AuthState | null;
  }
}
