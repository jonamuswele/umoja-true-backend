import { Hono } from 'hono';
import { getDb } from '../db.js';
import { logAdminAction } from '../middleware/auth.js';

export const authRoutes = new Hono();

function detectRequestLocation(c) {
  try {
    const cf = c?.req?.raw?.cf;
    const city = cf?.city ? String(cf.city).trim() : '';
    const countryCode = (cf?.country || c?.req?.header('CF-IPCountry') || '').trim().toUpperCase();
    let countryName = countryCode;
    if (countryCode && countryCode !== 'XX' && countryCode !== 'T1') {
      try {
        const dn = new Intl.DisplayNames(['en'], { type: 'region' });
        countryName = dn.of(countryCode) || countryCode;
      } catch (e) {
        countryName = countryCode;
      }
    } else {
      countryName = '';
    }
    if (city && countryName) return `${city}, ${countryName}`;
    return city || countryName || '';
  } catch (e) {
    return '';
  }
}

// GET /api/auth/setup-status (Check if initial super admin has been created)
authRoutes.get('/setup-status', async (c) => {
  const db = getDb(c);
  const detectedLocation = detectRequestLocation(c);
  try {
    const row = await db.queryOne('SELECT count(*) as count FROM users');
    const totalUsers = row ? Number(row.count) : 0;
    return c.json({
      hasAdmin: totalUsers > 0,
      totalUsers,
      detectedLocation
    });
  } catch (err) {
    return c.json({ hasAdmin: false, totalUsers: 0, detectedLocation });
  }
});

// POST /api/auth/login
authRoutes.post('/login', async (c) => {
  const db = getDb(c);
  const body = await c.req.json().catch(() => ({}));
  const { username, email, password } = body;

  const identifier = (username || email || '').trim();
  if (!identifier) {
    return c.json({ detail: 'Email or username is required' }, 400);
  }

  if (!password) {
    return c.json({ detail: 'Password is required' }, 400);
  }

  // Find user strictly in database
  const user = await db.queryOne(
    'SELECT * FROM users WHERE LOWER(email) = LOWER(?) OR LOWER(name) = LOWER(?)',
    [identifier, identifier]
  );

  if (!user) {
    return c.json({ detail: 'Invalid email or password' }, 401);
  }

  // Check 1: Account Suspension
  if (user.is_suspended) {
    return c.json({ 
      detail: 'This account has been suspended by the platform administrator.',
      is_suspended: true 
    }, 403);
  }

  // Check 2: Account Approval
  if (user.is_approved === 0) {
    return c.json({ 
      detail: 'Account pending administrator approval. Please wait for verification.',
      is_approved: false 
    }, 403);
  }

  // Check 3: Real Password Verification (Strict match, no demo bypasses)
  if (user.password !== password) {
    return c.json({ detail: 'Invalid email or password' }, 401);
  }

  return c.json(formatUser(user));
});

// POST /api/auth/register
authRoutes.post('/register', async (c) => {
  const db = getDb(c);
  const body = await c.req.json().catch(() => ({}));
  const { name, email, phone, location, password, roleTitle, role_title } = body;

  const userEmail = (email || '').trim().toLowerCase();
  const userName = (name || '').trim();
  const userPassword = (password || '').trim();
  const userLocation = (location || '').trim() || detectRequestLocation(c) || '';

  if (!userName) {
    return c.json({ detail: 'Full name is required' }, 400);
  }

  if (!userEmail || !userEmail.includes('@')) {
    return c.json({ detail: 'A valid email address is required' }, 400);
  }

  if (!userPassword || userPassword.length < 4) {
    return c.json({ detail: 'Password must be at least 4 characters long' }, 400);
  }

  // Check if account already exists
  const existing = await db.queryOne(
    'SELECT * FROM users WHERE LOWER(email) = LOWER(?)',
    [userEmail]
  );
  if (existing) {
    return c.json({ detail: 'An account with this email address already exists' }, 409);
  }

  // SYSTEM RULE: First created account becomes Super Admin!
  // All subsequent accounts are registered as regular users.
  const userCountRow = await db.queryOne('SELECT count(*) as count FROM users');
  const userCount = userCountRow ? Number(userCountRow.count) : 0;
  const isFirstAccount = userCount === 0;

  const assignedRole = isFirstAccount ? 'admin' : 'user';
  const assignedTitle = isFirstAccount 
    ? 'Chief Platform Director & Super Admin' 
    : (roleTitle || role_title || 'Verified Member');

  const userId = isFirstAccount ? `usr-admin-${Date.now()}` : `usr-${Date.now()}`;

  await db.execute(
    `INSERT INTO users (
      id, name, email, phone, location, avatar, role, role_title, password, 
      is_suspended, is_approved, currency, bio, member_since
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 'NGN', ?, ?)`,
    [
      userId,
      userName,
      userEmail,
      phone || '',
      userLocation,
      body.avatar || '',
      assignedRole,
      assignedTitle,
      userPassword,
      isFirstAccount 
        ? 'Platform Administrator overseeing platform operations, catalog, and verification.' 
        : 'Verified member of Umoja Terra platform.',
      'Active'
    ]
  );

  const createdUser = await db.queryOne('SELECT * FROM users WHERE id = ?', [userId]);
  
  if (isFirstAccount) {
    await logAdminAction(c, `Platform Super Admin created: ${userName} (${userEmail})`, userName);
  } else {
    await logAdminAction(c, `New user registered: ${userName} (${userEmail})`, 'System');
  }

  return c.json({
    ...formatUser(createdUser),
    isSuperAdminInitial: isFirstAccount
  }, 201);
});

// GET /api/auth/me
authRoutes.get('/me', async (c) => {
  const db = getDb(c);
  const username = c.req.header('X-User-Username');

  if (!username) {
    return c.json({ detail: 'Not authenticated' }, 401);
  }

  const user = await db.queryOne(
    'SELECT * FROM users WHERE LOWER(email) = LOWER(?) OR LOWER(name) = LOWER(?) OR id = ?',
    [username, username, username]
  );

  if (!user) {
    return c.json({ detail: 'User not found' }, 404);
  }

  return c.json(formatUser(user));
});

// PUT /api/auth/profile (Update current user's profile & uploaded avatar)
authRoutes.put('/profile', async (c) => {
  const db = getDb(c);
  let user = c.get('user');
  const username = c.req.header('X-User-Username');

  if (!user && username) {
    user = await db.queryOne(
      'SELECT * FROM users WHERE LOWER(email) = LOWER(?) OR LOWER(name) = LOWER(?) OR id = ?',
      [username, username, username]
    );
  }

  if (!user) {
    return c.json({ detail: 'Authentication required' }, 401);
  }

  const body = await c.req.json().catch(() => ({}));
  const nextName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : user.name;
  const nextPhone = body.phone !== undefined ? String(body.phone || '') : user.phone;
  const nextLocation = body.location !== undefined ? String(body.location || '') : user.location;
  const nextRoleTitle = (body.roleTitle || body.role_title) !== undefined
    ? String(body.roleTitle || body.role_title || '')
    : user.role_title;
  const nextCurrency = body.currency !== undefined ? String(body.currency || 'NGN') : user.currency;
  const nextBio = body.bio !== undefined ? String(body.bio || '') : user.bio;
  const nextAvatar = body.avatar !== undefined ? String(body.avatar || '') : user.avatar;

  await db.execute(
    `UPDATE users SET
      name = ?,
      phone = ?,
      location = ?,
      role_title = ?,
      currency = ?,
      bio = ?,
      avatar = ?
    WHERE id = ?`,
    [nextName, nextPhone, nextLocation, nextRoleTitle, nextCurrency, nextBio, nextAvatar, user.id]
  );

  const updated = await db.queryOne('SELECT * FROM users WHERE id = ?', [user.id]);

  // Keep owner profile pictures synced across user's listings and threads
  try {
    await db.execute(
      `UPDATE listings SET posted_by_avatar = ? WHERE LOWER(posted_by) = LOWER(?) OR LOWER(posted_by) = LOWER(?)`,
      [nextAvatar, user.name, user.email]
    );
    await db.execute(
      `UPDATE message_threads SET contact_avatar = ? WHERE LOWER(contact_name) = LOWER(?) OR LOWER(contact_name) = LOWER(?)`,
      [nextAvatar, user.name, user.email]
    );
  } catch (syncErr) {
    // Non-blocking sync
  }

  return c.json(formatUser(updated));
});

function formatUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    username: row.email || row.name,
    email: row.email,
    phone: row.phone,
    location: row.location,
    avatar: row.avatar,
    role: row.role,
    roleTitle: row.role_title,
    currency: row.currency,
    bio: row.bio,
    memberSince: row.member_since,
    isSuspended: !!row.is_suspended,
    isApproved: !!row.is_approved
  };
}
