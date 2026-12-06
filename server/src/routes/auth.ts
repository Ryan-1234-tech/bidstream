import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fjwt from '@fastify/jwt';
import fp from 'fastify-plugin';
import { config } from '../config.js';
import { pool } from '../db.js';
import { conflict, unauthorized } from '../lib/errors.js';
import { hashPassword, verifyPassword } from '../lib/password.js';

export type JwtUser = { sub: number; name: string; email: string };

declare module '@fastify/jwt' {
  interface FastifyJWT {
    payload: JwtUser;
    user: JwtUser;
  }
}
declare module 'fastify' {
  interface FastifyInstance {
    authenticate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}

export const authPlugin = fp(async (app: FastifyInstance) => {
  await app.register(fjwt, { secret: config.jwtSecret, sign: { expiresIn: '7d' } });
  app.decorate('authenticate', async (req: FastifyRequest) => {
    try {
      await req.jwtVerify();
    } catch {
      throw unauthorized();
    }
  });
});

const credsSchema = {
  type: 'object',
  required: ['email', 'password'],
  properties: {
    email: { type: 'string', format: 'email', maxLength: 200 },
    password: { type: 'string', minLength: 6, maxLength: 200 },
    name: { type: 'string', minLength: 1, maxLength: 60 },
  },
} as const;

export async function authRoutes(app: FastifyInstance) {
  const issue = (u: { id: number; name: string; email: string }) => ({
    token: app.jwt.sign({ sub: u.id, name: u.name, email: u.email }),
    user: { id: u.id, name: u.name, email: u.email },
  });

  app.post('/api/auth/register', { schema: { body: { ...credsSchema, required: ['email', 'password', 'name'] } } }, async (req) => {
    const { email, password, name } = req.body as { email: string; password: string; name: string };
    const hash = await hashPassword(password);
    try {
      const { rows } = await pool.query(
        `INSERT INTO users (email, name, password_hash) VALUES (lower($1), $2, $3) RETURNING id, name, email`,
        [email.trim(), name.trim(), hash],
      );
      return issue(rows[0]);
    } catch (e: any) {
      if (e.code === '23505') throw conflict('email_taken', 'An account with this email already exists');
      throw e;
    }
  });

  app.post('/api/auth/login', { schema: { body: credsSchema } }, async (req) => {
    const { email, password } = req.body as { email: string; password: string };
    const { rows } = await pool.query(`SELECT id, name, email, password_hash FROM users WHERE email = lower($1)`, [email.trim()]);
    if (!rows[0] || !(await verifyPassword(password, rows[0].password_hash))) throw unauthorized('invalid_credentials');
    return issue(rows[0]);
  });

  app.get('/api/me', { onRequest: [app.authenticate] }, async (req) => ({ user: { id: req.user.sub, name: req.user.name, email: req.user.email } }));
}
