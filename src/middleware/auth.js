import { getDb } from '../db.js';
import { getAuthSecret, verifyToken } from '../security.js';

/**
 * Authentication and authorization middleware.
 * Strictly verifies HMAC-signed Bearer session tokens (never trusts unsigned headers).
 */
export async function authMiddleware(c, next) {
  const authHeader = c.req.header('Authorization') || '';

  if (authHeader.startsWith('Bearer ')) {
    const rawToken = authHeader.slice(7).trim();
    if (rawToken) {
      const db = getDb(c);
      const secret = await getAuthSecret(c, db);
      const payload = await verifyToken(rawToken, secret);

      if (payload && payload.sub) {
        const user = await db.queryOne('SELECT * FROM users WHERE id = ?', [String(payload.sub)]);
        if (user) {
          if (user.is_suspended) {
            return c.json({
              error: 'Account Suspended',
              detail: 'Your account has been suspended by the platform administrator. Access denied.',
              is_suspended: true
            }, 403);
          }
          if (user.is_approved === 0) {
            return c.json({
              error: 'Pending Approval',
              detail: 'Account pending administrator approval.',
              is_approved: false
            }, 403);
          }
          if (user.email_verified === 0) {
            return c.json({
              error: 'Email Unverified',
              detail: 'Please confirm your email address via the verification link sent to your inbox.',
              requiresVerification: true
            }, 403);
          }
          c.set('user', user);
        }
      }
    }
  }

  await next();
}

/**
 * Require an authenticated user loaded via signed Bearer token.
 */
export async function requireAuth(c, next) {
  const user = c.get('user');
  if (!user) {
    return c.json({ error: 'Unauthorized', detail: 'Valid authentication token required. Please sign in again.' }, 401);
  }
  return next();
}

/**
 * Require administrator privileges verified from database + signed token.
 */
export async function requireAdmin(c, next) {
  const user = c.get('user');
  if (!user) {
    return c.json({ error: 'Unauthorized', detail: 'Valid authentication token required.' }, 401);
  }
  if (user.role !== 'admin') {
    return c.json({ error: 'Forbidden', detail: 'Platform Super Administrator privileges required' }, 403);
  }
  return next();
}

/**
 * Helper to log administrative actions to the audit trail.
 */
export async function logAdminAction(c, action, adminName = null) {
  try {
    const db = getDb(c);
    const user = c.get('user');
    const admin = String(adminName || user?.name || 'System').slice(0, 120);
    const safeAction = String(action || '').slice(0, 500);
    const logId = `log-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    await db.execute('INSERT INTO admin_logs (id, action, admin_name) VALUES (?, ?, ?)', [logId, safeAction, admin]);
  } catch (err) {
    console.error('Failed to write admin log:', err);
  }
}
