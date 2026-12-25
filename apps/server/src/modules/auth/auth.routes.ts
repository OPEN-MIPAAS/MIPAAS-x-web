/**
 * Account routes (all under /api/v1).
 *
 * Sign-up and sign-in
 *   POST   /auth/register                 create an account, sign in, send the verification e-mail
 *   POST   /auth/login                    identifier + password [+ mfa_code]; MFA on -> {mfa_required, mfa_token}
 *   POST   /auth/mfa/verify               {mfa_token, code} completes a sign-in
 *   POST   /auth/logout                   GET /auth/session (current user or authenticated=false)
 *   PATCH  /auth/profile                  DELETE /auth/account (patients: erase the account)
 * E-mail and passwords
 *   POST   /auth/verify-email/request|confirm   POST /auth/password/forgot|reset|change
 * Phone (SMS or WhatsApp codes)
 *   GET    /auth/phone                    POST /auth/phone/verify/request|confirm   POST /auth/phone/login/request|confirm
 * Two-step verification (TOTP)
 *   GET    /auth/mfa                      POST /auth/mfa/setup|enable|disable|recovery-codes
 * Devices
 *   GET    /auth/sessions                 DELETE /auth/sessions/:id   POST /auth/sessions/revoke-others
 * Doctors awaiting verification
 *   POST   /auth/license
 * Client audit events
 *   POST   /audit/events
 *
 * The web app receives the session as an HttpOnly cookie; the desktop app (client: "desktop")
 * receives the token in the body and never a cookie.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import type { AppContext } from '../../context.ts';
import type { Session } from '../../db/session.ts';
import { users, userSessions, type User } from '../../db/schema/index.ts';
import { rateLimit } from '../../hooks/rate-limit.ts';
import { requireUser } from '../../hooks/require-user.ts';
import {
  body,
  clearSessionCookie,
  me,
  meta,
  param,
  reader,
  setSessionCookie,
  tx,
} from '../../http/route-helpers.ts';
import { cleanText, text, truthy } from '../../lib/coerce.ts';
import { AppError } from '../../lib/errors.ts';
import { fail, ok, tooMany } from '../../lib/http.ts';
import { iso } from '../../lib/time.ts';
import { recordAudit, type RequestMeta } from '../audit/audit.service.ts';
import { normalizePhone } from '../messaging/phone.service.ts';
import { roleOf, WORKSTATION_ROLES } from '../rbac/rbac.ts';
import * as accounts from './accounts.service.ts';
import * as mfa from './mfa.service.ts';
import * as phoneAuth from './phone-auth.service.ts';
import * as sessions from './sessions.service.ts';
import { TTL } from './tokens.service.ts';
import { normalizeEmail, serializeUser } from './users.ts';

const MFA_EXPIRES_IN = Math.floor(TTL.mfa / 1000);

export function authRoutes(ctx: AppContext) {
  return (app: FastifyInstance): void => {
    const signedIn = requireUser();

    /** Open the session and build the answer for a web or desktop client. */
    async function signIn(
      session: Session,
      user: User,
      requestMeta: RequestMeta,
      options: { remember: boolean; client: sessions.ClientKind },
    ) {
      const { token, expiresAt } = await sessions.openSession(ctx, session, user, requestMeta, options);
      await recordAudit(session, {
        action: 'auth.login',
        meta: requestMeta,
        user,
        details: { client: options.client },
      });
      const payload = { user: await serializeUser(session.db, user), expires_at: expiresAt.toISOString() };
      return { payload, token };
    }

    /** A successful full sign-in clears the failed-attempt budget for the forms this person may type. */
    async function clearLoginBudget(user: User, ip: string): Promise<void> {
      await ctx.limiter.reset('login', `${user.email.toLowerCase()}|${ip}`);
      await ctx.limiter.reset('login', `${user.username.toLowerCase()}|${ip}`);
    }

    // ------------------------------------------------------------------------- sign-up / sign-in

    app.post(
      '/auth/register',
      { preHandler: [rateLimit(ctx, 'register_ip', (req) => req.ip)] },
      async (request, reply) => {
        const data = body(request);
        const requestMeta = meta(request);
        const result = await tx(ctx, request, async (session) => {
          const user = await accounts.createAccount(session.db, {
            name: text(data.name),
            email: text(data.email),
            password: text(data.password),
            organization: cleanText(data.organization, 150),
            accountType: text(data.account_type) || 'patient',
            licenseNumber: text(data.license_number),
            specialty: text(data.specialty),
            phone: text(data.phone),
            locale: text(data.locale),
          });
          const { token, expiresAt } = await sessions.openSession(ctx, session, user, requestMeta, {
            client: 'web',
          });
          await recordAudit(session, { action: 'auth.register', meta: requestMeta, user });
          await accounts.sendVerificationEmail(ctx, session, user);
          return {
            token,
            payload: {
              user: await serializeUser(session.db, user),
              expires_at: expiresAt.toISOString(),
              verification_email_sent: true,
            },
          };
        });
        request.log.info({ user_id: result.payload.user.id }, 'account_registered');
        setSessionCookie(reply, ctx, result.token, false);
        return ok(reply, result.payload, 201);
      },
    );

    app.post('/auth/login', async (request, reply) => {
      const data = body(request);
      const identifier = (text(data.identifier) || text(data.email)).trim();
      const password = text(data.password);
      const remember = truthy(data.remember);
      const client: sessions.ClientKind = data.client === 'desktop' ? 'desktop' : 'web';
      const requestMeta = meta(request);
      if (!identifier || !password) {
        return fail(reply, 'Enter your email and password.', 422, 'missing_credentials');
      }
      const wait = await ctx.limiter.hit('login', `${identifier.toLowerCase()}|${request.ip}`);
      if (wait > 0) {
        return tooMany(reply, wait);
      }

      return tx(ctx, request, async (session) => {
        const user = await accounts.authenticate(session.db, identifier, password);
        if (!user) {
          await recordAudit(session, {
            action: 'auth.login',
            meta: requestMeta,
            username: identifier.slice(0, 100),
            status: 'failure',
          });
          return fail(reply, 'Incorrect email or password.', 401, 'invalid_credentials');
        }
        if (!user.isActive) {
          await recordAudit(session, { action: 'auth.login', meta: requestMeta, user, status: 'denied' });
          return fail(
            reply,
            'This account has been deactivated. Contact your administrator.',
            403,
            'inactive',
          );
        }
        const role = roleOf(user.role);
        if (client === 'desktop' && !WORKSTATION_ROLES.has(role)) {
          await recordAudit(session, {
            action: 'auth.login',
            meta: requestMeta,
            user,
            status: 'denied',
            details: { client: 'desktop' },
          });
          return role === 'doctor_pending'
            ? fail(reply, 'Your doctor account is still being verified.', 403, 'verification_pending')
            : fail(reply, 'The diagnostic panel is for verified doctors only.', 403, 'not_clinician');
        }

        if (user.isMfaEnabled) {
          const code = text(data.mfa_code).trim();
          if (!code) {
            const challenge = await mfa.challenge(session.db, user, { remember, client });
            return ok(reply, { mfa_required: true, mfa_token: challenge, expires_in: MFA_EXPIRES_IN });
          }
          // Inline second factor: the per-account MFA budget applies here too.
          const mfaWait = await ctx.limiter.hit('mfa_user', user.id);
          if (mfaWait > 0) {
            return tooMany(reply, mfaWait);
          }
          if (!(await mfa.mfaCheck(ctx, session.db, user, code))) {
            await recordAudit(session, { action: 'auth.mfa', meta: requestMeta, user, status: 'failure' });
            return fail(reply, "That code isn't right.", 401, 'bad_code');
          }
        }

        await clearLoginBudget(user, request.ip);
        const { payload, token } = await signIn(session, user, requestMeta, { remember, client });
        if (client === 'desktop') {
          // Native client: the token goes in the body (kept in the app's Rust process); no cookie.
          return ok(reply, { ...payload, token });
        }
        setSessionCookie(reply, ctx, token, remember);
        return ok(reply, payload);
      });
    });

    app.post(
      '/auth/mfa/verify',
      {
        preHandler: [
          rateLimit(ctx, 'mfa_verify', (req) => `${text(body(req).mfa_token).slice(0, 16)}|${req.ip}`),
        ],
      },
      async (request, reply) => {
        const data = body(request);
        const requestMeta = meta(request);
        return tx(ctx, request, async (session) => {
          const pending = await mfa.challengeUser(session.db, text(data.mfa_token));
          if (!pending) {
            throw new AppError('Your sign-in expired. Please start again.', 401, 'challenge_expired');
          }
          // Attempts are counted per account, so fetching new challenges does not buy more guesses.
          const wait = await ctx.limiter.hit('mfa_user', pending.user.id);
          if (wait > 0) {
            return tooMany(reply, wait);
          }
          if (!(await mfa.mfaCheck(ctx, session.db, pending.user, text(data.code)))) {
            await recordAudit(session, {
              action: 'auth.mfa',
              meta: requestMeta,
              user: pending.user,
              status: 'failure',
            });
            throw new AppError("That code isn't right.", 401, 'bad_code');
          }
          if (!(await mfa.completeChallenge(session.db, pending.tokenId))) {
            throw new AppError('Your sign-in expired. Please start again.', 401, 'challenge_expired');
          }
          await recordAudit(session, { action: 'auth.mfa', meta: requestMeta, user: pending.user });
          await clearLoginBudget(pending.user, request.ip);
          const client: sessions.ClientKind = pending.meta.client === 'desktop' ? 'desktop' : 'web';
          const remember = Boolean(pending.meta.remember);
          const { payload, token } = await signIn(session, pending.user, requestMeta, { remember, client });
          if (client === 'desktop') {
            return ok(reply, { ...payload, token });
          }
          setSessionCookie(reply, ctx, token, remember);
          return ok(reply, payload);
        });
      },
    );

    // ------------------------------------------------------------------------- phone

    app.get('/auth/phone', { preHandler: signedIn }, async (request, reply) => {
      const user = me(request);
      return ok(reply, {
        available: ctx.phone.enabled(),
        channel: ctx.phone.channel,
        updates: ctx.phone.canSendUpdates(),
        phone: user.phone,
        verified: user.phoneVerifiedAt !== null,
      });
    });

    app.post(
      '/auth/phone/verify/request',
      { preHandler: [signedIn, rateLimit(ctx, 'phone_otp_send', (req) => me(req).id)] },
      async (request, reply) =>
        tx(ctx, request, async (session) => {
          const user = me(request);
          const masked = await phoneAuth.startPhoneVerification(ctx, session.db, user);
          await recordAudit(session, { action: 'auth.phone.request', meta: meta(request), user });
          return ok(reply, { sent: true, phone: masked });
        }),
    );

    app.post(
      '/auth/phone/verify/confirm',
      { preHandler: [signedIn, rateLimit(ctx, 'phone_otp_check', (req) => me(req).id)] },
      async (request, reply) =>
        tx(ctx, request, async (session) => {
          const user = me(request);
          const verified = await phoneAuth.confirmPhoneVerification(
            ctx,
            session.db,
            user,
            text(body(request).code),
          );
          await recordAudit(session, {
            action: 'auth.phone.confirm',
            meta: meta(request),
            user,
            status: verified ? 'success' : 'failure',
          });
          if (!verified) {
            return fail(reply, "That code isn't right, or it has expired.", 401, 'bad_code');
          }
          const [fresh] = await session.db.select().from(users).where(eq(users.id, user.id));
          return ok(reply, { verified: true, user: await serializeUser(session.db, fresh ?? user) });
        }),
    );

    /** Budgets keyed on the normalised number, so formatting variations share one budget. */
    const phoneIdentity = (request: FastifyRequest): string => {
      const raw = text(body(request).phone);
      return `${normalizePhone(raw) ?? raw.trim()}|${request.ip}`;
    };
    const phoneOnly = (request: FastifyRequest): string => {
      const raw = text(body(request).phone);
      return normalizePhone(raw) ?? raw.trim();
    };

    app.post(
      '/auth/phone/login/request',
      {
        preHandler: [
          rateLimit(ctx, 'phone_otp_send', phoneIdentity),
          rateLimit(ctx, 'phone_number', phoneOnly),
        ],
      },
      async (request, reply) => {
        await tx(ctx, request, (session) => phoneAuth.startPhoneLogin(ctx, session.db, body(request).phone));
        // Same answer whether or not the number belongs to an account.
        return ok(reply, { sent: true });
      },
    );

    app.post(
      '/auth/phone/login/confirm',
      {
        preHandler: [
          rateLimit(ctx, 'phone_otp_check', phoneIdentity),
          rateLimit(ctx, 'phone_number', phoneOnly),
        ],
      },
      async (request, reply) => {
        const data = body(request);
        const remember = truthy(data.remember);
        const requestMeta = meta(request);
        return tx(ctx, request, async (session) => {
          const user = await phoneAuth.completePhoneLogin(ctx, session.db, data.phone, text(data.code));
          if (!user) {
            await recordAudit(session, {
              action: 'auth.phone.login',
              meta: requestMeta,
              username: text(data.phone).slice(0, 100),
              status: 'failure',
            });
            return fail(reply, "That code isn't right, or it has expired.", 401, 'bad_code');
          }
          if (user.isMfaEnabled) {
            // A phone code replaces the password, not the authenticator app.
            const challenge = await mfa.challenge(session.db, user, { remember, client: 'web' });
            return ok(reply, { mfa_required: true, mfa_token: challenge, expires_in: MFA_EXPIRES_IN });
          }
          const { payload, token } = await signIn(session, user, requestMeta, { remember, client: 'web' });
          setSessionCookie(reply, ctx, token, remember);
          return ok(reply, payload);
        });
      },
    );

    // ------------------------------------------------------------------------- session

    app.post('/auth/logout', async (request, reply) => {
      await tx(ctx, request, async (session) => {
        const user = await sessions.revokeSession(session.db, request.auth?.token ?? null);
        if (user) {
          await recordAudit(session, { action: 'auth.logout', meta: meta(request), user });
        }
      });
      clearSessionCookie(reply);
      return ok(reply, { signed_out: true });
    });

    app.get('/auth/session', async (request, reply) => {
      const auth = request.auth;
      if (!auth) {
        return ok(reply, {
          authenticated: false,
          user: null,
          phone_login: ctx.phone.enabled(),
          phone_channel: ctx.phone.channel,
        });
      }
      const db = reader(ctx, request).db;
      const [row] = await db
        .select({ expiresAt: userSessions.expiresAt })
        .from(userSessions)
        .where(eq(userSessions.id, auth.sessionId));
      return ok(reply, {
        authenticated: true,
        user: await serializeUser(db, auth.user),
        expires_at: iso(row?.expiresAt ?? null),
      });
    });

    app.patch('/auth/profile', { preHandler: signedIn }, async (request, reply) => {
      const data = body(request);
      return tx(ctx, request, async (session) => {
        const user = await accounts.updateProfile(session.db, me(request), data);
        await recordAudit(session, {
          action: 'auth.profile.update',
          meta: meta(request),
          user,
          details: { fields: Object.keys(data).sort().slice(0, 20) },
        });
        return ok(reply, { user: await serializeUser(session.db, user) });
      });
    });

    app.delete(
      '/auth/account',
      { preHandler: [signedIn, rateLimit(ctx, 'login', (req) => `delete|${me(req).id}`)] },
      async (request, reply) => {
        const data = body(request);
        const user = me(request);
        const userId = await tx(ctx, request, async (session) => {
          const id = await accounts.deletePatientAccount(
            ctx,
            session,
            user,
            text(data.password),
            text(data.code) || null,
          );
          await recordAudit(session, {
            action: 'auth.account.delete',
            meta: meta(request),
            username: user.username,
            resourceId: id,
          });
          return id;
        });
        // The rows are gone; now the files. A failure here leaves orphaned files, never a half-deleted account.
        try {
          await ctx.files.patients.deleteOwner(userId);
        } catch (error) {
          request.log.error({ err: error, user_id: userId }, 'account_files_not_removed');
        }
        await ctx.events.forget(userId);
        request.log.info({ user_id: userId }, 'account_deleted');
        clearSessionCookie(reply);
        return ok(reply, { deleted: true });
      },
    );

    // ------------------------------------------------------------------------- e-mail verification

    app.post(
      '/auth/verify-email/request',
      { preHandler: [signedIn, rateLimit(ctx, 'verify_request', (req) => me(req).id)] },
      async (request, reply) => {
        const user = me(request);
        if (user.emailVerifiedAt !== null) {
          return ok(reply, { sent: false, already_verified: true });
        }
        await tx(ctx, request, async (session) => {
          await accounts.sendVerificationEmail(ctx, session, user);
          await recordAudit(session, { action: 'auth.verify_email.request', meta: meta(request), user });
        });
        return ok(reply, { sent: true });
      },
    );

    app.post('/auth/verify-email/confirm', async (request, reply) =>
      tx(ctx, request, async (session) => {
        const user = await accounts.confirmEmail(ctx, session, text(body(request).token));
        await recordAudit(session, { action: 'auth.verify_email.confirm', meta: meta(request), user });
        return ok(reply, { verified: true, user: await serializeUser(session.db, user) });
      }),
    );

    // ------------------------------------------------------------------------- passwords

    app.post('/auth/password/forgot', async (request, reply) => {
      const email = normalizeEmail(text(body(request).email));
      if (!email) {
        return fail(reply, 'Enter your e-mail address.', 422, 'invalid_email');
      }
      for (const [scope, identity] of [
        ['password_forgot', `${email}|${request.ip}`],
        ['password_forgot_email', email],
      ] as const) {
        const wait = await ctx.limiter.hit(scope, identity);
        if (wait > 0) {
          return tooMany(reply, wait);
        }
      }
      await tx(ctx, request, async (session) => {
        await accounts.sendPasswordReset(ctx, session, email);
        await recordAudit(session, {
          action: 'auth.password.forgot',
          meta: meta(request),
          username: email.slice(0, 100),
        });
      });
      // Same answer whether or not the address exists.
      return ok(reply, { sent: true });
    });

    app.post('/auth/password/reset', async (request, reply) => {
      const data = body(request);
      const requestMeta = meta(request);
      const result = await tx(ctx, request, async (session) => {
        const user = await accounts.resetPassword(ctx, session, text(data.token), text(data.password));
        await recordAudit(session, { action: 'auth.password.reset', meta: requestMeta, user });
        const { token, expiresAt } = await sessions.openSession(ctx, session, user, requestMeta, {
          client: 'web',
        });
        return {
          token,
          payload: { user: await serializeUser(session.db, user), expires_at: expiresAt.toISOString() },
        };
      });
      setSessionCookie(reply, ctx, result.token, false);
      return ok(reply, result.payload);
    });

    app.post('/auth/password/change', { preHandler: signedIn }, async (request, reply) => {
      const data = body(request);
      await tx(ctx, request, async (session) => {
        const user = me(request);
        await accounts.changePassword(
          ctx,
          session,
          user,
          text(data.current_password),
          text(data.new_password),
          request.auth?.token ?? null,
        );
        await recordAudit(session, { action: 'auth.password.change', meta: meta(request), user });
      });
      return ok(reply, { changed: true });
    });

    // ------------------------------------------------------------------------- MFA

    app.get('/auth/mfa', { preHandler: signedIn }, async (request, reply) => {
      const user = me(request);
      return ok(reply, {
        enabled: user.isMfaEnabled,
        enabled_at: iso(user.mfaEnabledAt),
        recovery_codes_left: user.isMfaEnabled
          ? await mfa.recoveryCodesLeft(reader(ctx, request).db, user.id)
          : 0,
      });
    });

    app.post('/auth/mfa/setup', { preHandler: signedIn }, async (request, reply) => {
      const user = me(request);
      if (user.isMfaEnabled) {
        return fail(reply, 'Two-step verification is already on.', 409, 'mfa_enabled');
      }
      const { secret, uri } = await tx(ctx, request, (session) => mfa.beginSetup(ctx, session.db, user));
      return ok(reply, { secret, otpauth_uri: uri });
    });

    app.post('/auth/mfa/enable', { preHandler: signedIn }, async (request, reply) =>
      tx(ctx, request, async (session) => {
        const user = me(request);
        const codes = await mfa.enable(ctx, session, user, text(body(request).code));
        await recordAudit(session, { action: 'auth.mfa.enable', meta: meta(request), user });
        return ok(reply, { enabled: true, recovery_codes: codes });
      }),
    );

    app.post(
      '/auth/mfa/disable',
      { preHandler: [signedIn, rateLimit(ctx, 'mfa_user', (req) => me(req).id)] },
      async (request, reply) =>
        tx(ctx, request, async (session) => {
          const data = body(request);
          const user = me(request);
          await mfa.disable(ctx, session, user, text(data.password), text(data.code));
          await recordAudit(session, { action: 'auth.mfa.disable', meta: meta(request), user });
          return ok(reply, { enabled: false });
        }),
    );

    app.post(
      '/auth/mfa/recovery-codes',
      { preHandler: [signedIn, rateLimit(ctx, 'mfa_user', (req) => me(req).id)] },
      async (request, reply) =>
        tx(ctx, request, async (session) => {
          const user = me(request);
          const codes = await mfa.regenerateCodes(ctx, session.db, user, text(body(request).code));
          await recordAudit(session, { action: 'auth.mfa.recovery_codes', meta: meta(request), user });
          return ok(reply, { recovery_codes: codes });
        }),
    );

    // ------------------------------------------------------------------------- devices

    app.get('/auth/sessions', { preHandler: signedIn }, async (request, reply) =>
      ok(reply, {
        sessions: await sessions.listSessions(
          reader(ctx, request).db,
          me(request).id,
          request.auth?.token ?? null,
        ),
      }),
    );

    app.delete('/auth/sessions/:sessionId', { preHandler: signedIn }, async (request, reply) => {
      const sessionId = param(request, 'sessionId');
      const revoked = await tx(ctx, request, async (session) => {
        const user = me(request);
        const done = await sessions.revokeSessionById(session.db, user.id, sessionId);
        if (done) {
          await recordAudit(session, {
            action: 'auth.session.revoke',
            meta: meta(request),
            user,
            resourceId: sessionId,
          });
        }
        return done;
      });
      return revoked ? ok(reply, { revoked: true }) : fail(reply, 'Session not found.', 404);
    });

    app.post('/auth/sessions/revoke-others', { preHandler: signedIn }, async (request, reply) => {
      const count = await tx(ctx, request, async (session) => {
        const user = me(request);
        const n = await sessions.revokeOtherSessions(session.db, user.id, request.auth?.token ?? null);
        await recordAudit(session, { action: 'auth.session.revoke_others', meta: meta(request), user });
        return n;
      });
      return ok(reply, { revoked: count });
    });

    // ------------------------------------------------------------------------- doctors

    app.post('/auth/license', { preHandler: signedIn }, async (request, reply) =>
      tx(ctx, request, async (session) => {
        const data = body(request);
        const user = me(request);
        await accounts.resubmitLicence(session.db, user, text(data.license_number), text(data.specialty));
        await recordAudit(session, { action: 'auth.license.resubmit', meta: meta(request), user });
        return ok(reply, { user: await serializeUser(session.db, user) });
      }),
    );

    // ------------------------------------------------------------------------- client audit events

    app.post('/audit/events', async (request, reply) => {
      const data = body(request);
      const action = text(data.action).trim().slice(0, 100);
      const resource = text(data.resource).trim().slice(0, 100);
      const decision = data.decision === 'deny' ? 'deny' : 'allow';
      if (!action) {
        return fail(reply, "Missing 'action'.", 422, 'invalid_request');
      }
      const user = request.auth?.user;
      if (!user) {
        return fail(reply, 'Sign in to record clinical actions.', 401, 'unauthenticated');
      }
      const separator = resource.indexOf(':');
      const resourceType = separator === -1 ? resource : resource.slice(0, separator);
      const resourceId = separator === -1 ? '' : resource.slice(separator + 1);
      const details =
        data.details !== null && typeof data.details === 'object' && !Array.isArray(data.details)
          ? (data.details as Record<string, unknown>)
          : null;
      await tx(ctx, request, (session) =>
        recordAudit(session, {
          action,
          meta: meta(request),
          user,
          status: decision === 'allow' ? 'success' : 'denied',
          resourceType: resourceType || 'client',
          resourceId: resourceId || null,
          details,
        }),
      );
      return ok(reply, { recorded: true }, 201);
    });
  };
}
