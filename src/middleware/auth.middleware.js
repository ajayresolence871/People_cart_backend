import jwt from 'jsonwebtoken';
import prisma from '../config/database.js';

const VALID_ROLES = new Set(['CUSTOMER', 'ADMIN', 'DELIVERY_PARTNER']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function createAuthenticateUser(database = prisma) {
  return async (req, res, next) => {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        message: 'Authentication token is required',
      });
    }

    const token = authHeader.slice('Bearer '.length);
    if (!token || token.trim() !== token || token.includes(' ')) {
      return res.status(401).json({
        success: false,
        message: 'Invalid authentication token',
      });
    }

    const jwtSecret = process.env.JWT_SECRET;
    if (!jwtSecret) {
      return res.status(500).json({
        success: false,
        message: 'Authentication service is not configured',
      });
    }

    let decoded;
    try {
      decoded = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] });
    } catch {
      return res.status(401).json({
        success: false,
        message: 'Invalid or expired authentication token',
      });
    }

    if (
      !decoded ||
      typeof decoded !== 'object' ||
      typeof decoded.sub !== 'string' ||
      !UUID_PATTERN.test(decoded.sub) ||
      typeof decoded.role !== 'string' ||
      !VALID_ROLES.has(decoded.role)
    ) {
      return res.status(401).json({
        success: false,
        message: 'Invalid authentication token',
      });
    }

    let account;
    try {
      account = await database.user.findUnique({
        where: { id: decoded.sub },
        select: { id: true, role: true, isActive: true },
      });
    } catch {
      return res.status(503).json({
        success: false,
        message: 'Authentication service is temporarily unavailable',
      });
    }

    if (!account) {
      return res.status(401).json({
        success: false,
        message: 'Invalid or expired authentication token',
      });
    }

    if (!account.isActive) {
      return res.status(403).json({
        success: false,
        message: 'Your account is inactive',
      });
    }

    if (!VALID_ROLES.has(account.role) || account.role !== decoded.role) {
      return res.status(401).json({
        success: false,
        message: 'Invalid or expired authentication token',
      });
    }

    req.user = { id: account.id, role: account.role };
    return next();
  };
}

export const authenticateUser = createAuthenticateUser();

export const authorizeRoles = (...allowedRoles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: 'Authentication token is required',
      });
    }

    if (!allowedRoles.length || !allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'You do not have permission to access this resource',
      });
    }

    next();
  };
};

export const requireAuth = authenticateUser;
