import jwt from 'jsonwebtoken';
import { createAuthenticateUser } from '../src/middleware/auth.middleware.js';

export function createTestAuthentication(secret) {
  const accounts = new Map();
  const database = {
    user: {
      async findUnique({ where }) {
        return accounts.get(where.id) ?? null;
      },
    },
  };

  return {
    authenticate: createAuthenticateUser(database),
    issueToken(userId, role = 'CUSTOMER', options = {}) {
      accounts.set(userId, { id: userId, role, isActive: true });
      return jwt.sign({ role }, secret, {
        algorithm: 'HS256',
        subject: userId,
        expiresIn: '5m',
        ...options,
      });
    },
  };
}
