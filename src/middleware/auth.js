import { getDb } from '../db.js';

/**
 * Authentication and authorization middleware.
 * Verifies caller identity and enforces account status.
 */
export async function authMiddleware(c, next) {
  const db = getDb(c);
  
  // Extract user identifier from headers
  const authHeader = c.req.header('Authorization');
  const userUsername = c.req.header('X-User-Username');

  let user = null;

  if (userUsername) {
    user = await db.queryOne(
      'SELECT * FROM users WHERE LOWER(email) = LOWER(?) OR LOWER(name) = LOWER(?) OR id = ?',
      [userUsername, userUsername, userUsername]
    );
  } else if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.replace('Bearer ', '').trim();
    user = await db.queryOne('SELECT * FROM users WHERE id = ? OR LOWER(email) = LOWER(?)', [token, token]);
  }

  // Attach user to context if identified
  if (user) {
    if (user.is_suspended) {
      return c.json({ 
        error: 'Account Suspended', 
        message: 'Your account has been suspended by the platform administrator. Access denied.',
        is_suspended: true 
      }, 403);
    }
    c.set('user', user);
  }

  await next();
}

/**
 * Require authenticated user.
 */
export function requireAuth(c, next) {
  const user = c.get('user');
  const username = c.req.header('X-User-Username');

  if (!user && !username) {
    return c.json({ error: 'Unauthorized', message: 'Authentication required' }, 401);
  }
  return next();
}

/**
 * Require administrator privileges.
 * Verifies that the user in the database actually has role === 'admin'.
 */
export async function requireAdmin(c, next) {
  const db = getDb(c);
  let user = c.get('user');

  if (!user) {
    const username = c.req.header('X-User-Username');
    if (username) {
      user = await db.queryOne(
        'SELECT * FROM users WHERE (LOWER(email) = LOWER(?) OR LOWER(name) = LOWER(?) OR id = ?) AND role = ?',
        [username, username, username, 'admin']
      );
    }
  }

  if (!user || user.role !== 'admin') {
    return c.json({ error: 'Forbidden', message: 'Platform Super Administrator privileges required' }, 403);
  }
  
  c.set('user', user);
  return next();
}

/**
 * Helper to log administrative actions to the audit trail.
 */
export async function logAdminAction(c, action, adminName = null) {
  try {
    const db = getDb(c);
    const user = c.get('user');
    const headerAdmin = c.req.header('X-User-Username');
    const admin = adminName || user?.name || headerAdmin || 'Super Admin';
    const logId = `log-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    await db.execute('INSERT INTO admin_logs (id, action, admin_name) VALUES (?, ?, ?)', [logId, action, admin]);
  } catch (err) {
    console.error('Failed to write admin log:', err);
  }
}
