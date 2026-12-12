import { Hono } from 'hono';
import { getDb } from '../db.js';
import { requireAuth, logAdminAction } from '../middleware/auth.js';
import {
  hashPassword,
  verifyPassword,
  isHashedPassword,
  validatePassword,
  validateEmail,
  isValidEmailFormat,
  getAuthSecret,
  signToken,
  generateVerificationToken,
  hashOpaqueToken,
  rateLimit,
  resetRateLimit,
  clientIp,
  cleanStr,
  safeImageUrl
} from '../security.js';
import { sendVerificationEmail, resolvePublicAppUrl } from '../mailer.js';

export const authRoutes = new Hono();

const VERIFICATION_TTL_SECONDS = 60 * 60 * 24; // 24 hours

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
      } catch {
        countryName = countryCode;
      }
    } else {
      countryName = '';
    }
    if (city && countryName) return `${city}, ${countryName}`;
    return city || countryName || '';
  } catch {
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
  } catch {
    return c.json({ hasAdmin: false, totalUsers: 0, detectedLocation });
  }
});

// POST /api/auth/login
authRoutes.post('/login', async (c) => {
  const db = getDb(c);
  const body = await c.req.json().catch(() => ({}));
  const identifier = cleanStr(body.username || body.email, 254);
  const password = typeof body.password === 'string' ? body.password : '';

  if (!identifier) {
    return c.json({ detail: 'Email or username is required' }, 400);
  }
  if (!password) {
    return c.json({ detail: 'Password is required' }, 400);
  }

  // Brute-force protection (10 attempts per 15 minutes per IP + account)
  const ip = clientIp(c);
  const rlKey = `login:${ip}:${identifier.toLowerCase()}`;
  const rl = rateLimit(rlKey, 10, 15 * 60 * 1000);
  if (!rl.allowed) {
    return c.json({ detail: `Too many sign-in attempts. Please wait ${rl.retryAfter}s before trying again.` }, 429);
  }

  const user = await db.queryOne(
    'SELECT * FROM users WHERE LOWER(email) = LOWER(?) OR LOWER(name) = LOWER(?)',
    [identifier, identifier]
  );

  // If account is not yet in `users`, check if it is awaiting email confirmation in `pending_registrations`
  if (!user) {
    const pending = await db.queryOne(
      'SELECT * FROM pending_registrations WHERE LOWER(email) = LOWER(?) OR LOWER(name) = LOWER(?)',
      [identifier, identifier]
    );
    if (pending && await verifyPassword(password, pending.password_hash)) {
      return c.json({
        detail: 'Your email address has not been confirmed yet. Please click the verification link sent to your inbox to activate your account.',
        requiresVerification: true,
        email: pending.email
      }, 403);
    }
    return c.json({ detail: 'Invalid email or password' }, 401);
  }

  const passwordValid = await verifyPassword(password, user.password);
  if (!passwordValid) {
    return c.json({ detail: 'Invalid email or password' }, 401);
  }

  if (user.email_verified === 0) {
    return c.json({
      detail: 'Please confirm your email address via the verification link sent to your inbox.',
      requiresVerification: true,
      email: user.email
    }, 403);
  }

  if (user.is_suspended) {
    return c.json({
      detail: 'This account has been suspended by the platform administrator.',
      is_suspended: true
    }, 403);
  }

  if (user.is_approved === 0) {
    return c.json({
      detail: 'Account pending administrator approval. Please wait for verification.',
      is_approved: false
    }, 403);
  }

  // Transparently migrate legacy plaintext password rows to PBKDF2-SHA256
  if (!isHashedPassword(user.password)) {
    const upgradedHash = await hashPassword(password);
    await db.execute('UPDATE users SET password = ? WHERE id = ?', [upgradedHash, user.id]);
  }

  resetRateLimit(rlKey);

  const secret = await getAuthSecret(c, db);
  const token = await signToken({ sub: user.id, role: user.role }, secret);

  return c.json({
    ...formatUser(user),
    token
  });
});

// POST /api/auth/register
// 1. Strictly verifies email domain/mailbox existence & password policy.
// 2. Stages registration in `pending_registrations` (does NOT create a `users` account yet).
// 3. Dispatches a one-time confirmation link to the user's email.
authRoutes.post('/register', async (c) => {
  const db = getDb(c);
  const ip = clientIp(c);
  const regRl = rateLimit(`register:${ip}`, 10, 15 * 60 * 1000);
  if (!regRl.allowed) {
    return c.json({ detail: 'Too many registration attempts. Please try again shortly.' }, 429);
  }

  const body = await c.req.json().catch(() => ({}));
  const userName = cleanStr(body.name || body.label || body.username, 120);
  const rawEmail = cleanStr(body.email || (String(body.username || '').includes('@') ? body.username : ''), 254);
  const userPassword = typeof body.password === 'string' ? body.password : '';
  const userPhone = cleanStr(body.phone, 40);
  const userLocation = cleanStr(body.location, 160) || detectRequestLocation(c) || '';
  const safeAvatar = safeImageUrl(body.avatar || '');
  const roleTitle = cleanStr(body.roleTitle || body.role_title, 100) || 'Verified Member';

  if (!userName || userName.length < 2) {
    return c.json({ detail: 'Full name (at least 2 characters) is required' }, 400);
  }

  // Strict email existence check (RFC syntax + reserved/disposable block + live DNS MX/A + optional mailbox API)
  const emailCheck = await validateEmail(rawEmail, c?.env);
  if (!emailCheck.valid) {
    return c.json({ detail: emailCheck.reason }, 400);
  }
  const userEmail = emailCheck.normalized;

  // Password policy validation
  const pwError = validatePassword(userPassword);
  if (pwError) {
    return c.json({ detail: pwError }, 400);
  }

  // Reject if a confirmed account already exists
  const existing = await db.queryOne(
    'SELECT id FROM users WHERE LOWER(email) = LOWER(?)',
    [userEmail]
  );
  if (existing) {
    return c.json({ detail: 'An account with this email address already exists' }, 409);
  }

  const nowSec = Math.floor(Date.now() / 1000);
  await db.execute('DELETE FROM pending_registrations WHERE expires_at < ?', [nowSec]);

  const pendingId = `pend-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const passwordHash = await hashPassword(userPassword);
  const { token: verifyToken, tokenHash } = await generateVerificationToken();
  const expiresAt = nowSec + VERIFICATION_TTL_SECONDS;

  const existingPending = await db.queryOne(
    'SELECT id FROM pending_registrations WHERE LOWER(email) = LOWER(?)',
    [userEmail]
  );

  if (existingPending) {
    await db.execute(
      `UPDATE pending_registrations SET
        name = ?, phone = ?, location = ?, avatar = ?, role_title = ?,
        password_hash = ?, token_hash = ?, expires_at = ?
       WHERE id = ?`,
      [userName, userPhone, userLocation, safeAvatar, roleTitle, passwordHash, tokenHash, expiresAt, existingPending.id]
    );
  } else {
    await db.execute(
      `INSERT INTO pending_registrations (
        id, name, email, phone, location, avatar, role_title, password_hash, token_hash, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [pendingId, userName, userEmail, userPhone, userLocation, safeAvatar, roleTitle, passwordHash, tokenHash, expiresAt]
    );
  }

  const mailResult = await sendVerificationEmail(c, {
    toEmail: userEmail,
    toName: userName,
    token: verifyToken
  });

  if (!mailResult.sent) {
    await db.execute('DELETE FROM pending_registrations WHERE LOWER(email) = LOWER(?)', [userEmail]);
    return c.json({ detail: mailResult.error || 'Could not send verification email to this address.' }, 400);
  }

  await logAdminAction(c, `Verification email sent for pending registration: ${userName} (${userEmail})`, 'System');

  return c.json({
    pendingVerification: true,
    email: userEmail,
    delivery: mailResult.provider,
    detail: `A verification link has been sent to ${userEmail}. Please check your inbox and click the link to confirm and create your account.`
  }, 202);
});

// GET /api/auth/verify-email?token=... (Redirects browser links cleanly to the frontend verifier)
authRoutes.get('/verify-email', async (c) => {
  const token = cleanStr(c.req.query('token'), 256);
  const appUrl = resolvePublicAppUrl(c);
  if (!token) {
    return c.redirect(`${appUrl}/`, 302);
  }
  return c.redirect(`${appUrl}/?verify_email=${encodeURIComponent(token)}`, 302);
});

// POST /api/auth/verify-email (Consumes one-time verification token & creates the confirmed account)
authRoutes.post('/verify-email', async (c) => {
  const db = getDb(c);
  const ip = clientIp(c);
  const rl = rateLimit(`verify-email:${ip}`, 15, 15 * 60 * 1000);
  if (!rl.allowed) {
    return c.json({ detail: 'Too many verification attempts. Please wait a few minutes.' }, 429);
  }

  const body = await c.req.json().catch(() => ({}));
  const rawToken = cleanStr(body.token || c.req.query('token'), 256);
  if (!rawToken) {
    return c.json({ detail: 'Verification token is required.' }, 400);
  }

  const tokenHash = await hashOpaqueToken(rawToken);
  const pending = await db.queryOne(
    'SELECT * FROM pending_registrations WHERE token_hash = ?',
    [tokenHash]
  );

  if (!pending) {
    return c.json({
      detail: 'This verification link is invalid or has already been used. Please sign in or request a new link.'
    }, 400);
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (Number(pending.expires_at) < nowSec) {
    await db.execute('DELETE FROM pending_registrations WHERE id = ?', [pending.id]);
    return c.json({
      detail: 'This verification link has expired. Please register again to receive a fresh link.'
    }, 400);
  }

  // Guard against race / duplicate confirmation
  const existingUser = await db.queryOne(
    'SELECT * FROM users WHERE LOWER(email) = LOWER(?)',
    [pending.email]
  );
  if (existingUser) {
    await db.execute('DELETE FROM pending_registrations WHERE id = ?', [pending.id]);
    if (existingUser.email_verified === 0) {
      await db.execute('UPDATE users SET email_verified = 1 WHERE id = ?', [existingUser.id]);
    }
    const secret = await getAuthSecret(c, db);
    const token = await signToken({ sub: existingUser.id, role: existingUser.role }, secret);
    return c.json({
      verified: true,
      ...formatUser({ ...existingUser, email_verified: 1 }),
      token
    });
  }

  // First confirmed account becomes Super Admin; subsequent confirmed accounts are regular users.
  const userCountRow = await db.queryOne('SELECT count(*) as count FROM users');
  const userCount = userCountRow ? Number(userCountRow.count) : 0;
  const isFirstAccount = userCount === 0;

  const assignedRole = isFirstAccount ? 'admin' : 'user';
  const assignedTitle = isFirstAccount
    ? 'Chief Platform Director & Super Admin'
    : (pending.role_title || 'Verified Member');
  const userId = isFirstAccount
    ? `usr-admin-${Date.now()}`
    : `usr-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

  await db.execute(
    `INSERT INTO users (
      id, name, email, phone, location, avatar, role, role_title, password,
      is_suspended, is_approved, email_verified, currency, bio, member_since
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, 1, 'NGN', ?, 'Active')`,
    [
      userId,
      pending.name,
      pending.email,
      pending.phone || '',
      pending.location || '',
      pending.avatar || '',
      assignedRole,
      assignedTitle,
      pending.password_hash,
      isFirstAccount
        ? 'Platform Administrator overseeing platform operations, catalog, and verification.'
        : 'Verified member of Umoja Terra platform.'
    ]
  );

  await db.execute('DELETE FROM pending_registrations WHERE id = ?', [pending.id]);

  const createdUser = await db.queryOne('SELECT * FROM users WHERE id = ?', [userId]);

  if (isFirstAccount) {
    await logAdminAction(c, `Platform Super Admin confirmed & created: ${pending.name} (${pending.email})`, pending.name);
  } else {
    await logAdminAction(c, `Email confirmed & user created: ${pending.name} (${pending.email})`, 'System');
  }

  const secret = await getAuthSecret(c, db);
  const sessionToken = await signToken({ sub: createdUser.id, role: createdUser.role }, secret);

  return c.json({
    verified: true,
    ...formatUser(createdUser),
    token: sessionToken,
    isSuperAdminInitial: isFirstAccount
  }, 201);
});

// POST /api/auth/resend-verification
authRoutes.post('/resend-verification', async (c) => {
  const db = getDb(c);
  const body = await c.req.json().catch(() => ({}));
  const rawEmail = cleanStr(body.email, 254).toLowerCase();

  if (!isValidEmailFormat(rawEmail)) {
    return c.json({ detail: 'Please enter a valid email address.' }, 400);
  }

  const ip = clientIp(c);
  const rl = rateLimit(`resend:${ip}:${rawEmail}`, 3, 10 * 60 * 1000);
  if (!rl.allowed) {
    return c.json({ detail: `Please wait ${rl.retryAfter}s before requesting another verification email.` }, 429);
  }

  const existingUser = await db.queryOne('SELECT * FROM users WHERE LOWER(email) = LOWER(?)', [rawEmail]);
  if (existingUser && existingUser.email_verified !== 0) {
    return c.json({ detail: 'This email address is already confirmed. You can sign in now.' }, 400);
  }

  let pending = await db.queryOne('SELECT * FROM pending_registrations WHERE LOWER(email) = LOWER(?)', [rawEmail]);

  if (!pending && existingUser && existingUser.email_verified === 0) {
    // Support resending for any unverified user row
    const { token: verifyToken, tokenHash } = await generateVerificationToken();
    const expiresAt = Math.floor(Date.now() / 1000) + VERIFICATION_TTL_SECONDS;
    const pendingId = `pend-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    await db.execute(
      `INSERT INTO pending_registrations (
        id, name, email, phone, location, avatar, role_title, password_hash, token_hash, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        pendingId,
        existingUser.name,
        existingUser.email,
        existingUser.phone || '',
        existingUser.location || '',
        existingUser.avatar || '',
        existingUser.role_title || 'Verified Member',
        existingUser.password,
        tokenHash,
        expiresAt
      ]
    );
    const mailResult = await sendVerificationEmail(c, {
      toEmail: existingUser.email,
      toName: existingUser.name,
      token: verifyToken
    });
    if (!mailResult.sent) {
      return c.json({ detail: mailResult.error || 'Failed to send verification email.' }, 400);
    }
    return c.json({
      pendingVerification: true,
      email: existingUser.email,
      detail: `A new verification link has been sent to ${existingUser.email}.`
    });
  }

  if (!pending) {
    return c.json({ detail: 'No pending registration found for this email. Please create an account first.' }, 404);
  }

  const { token: verifyToken, tokenHash } = await generateVerificationToken();
  const expiresAt = Math.floor(Date.now() / 1000) + VERIFICATION_TTL_SECONDS;

  await db.execute(
    'UPDATE pending_registrations SET token_hash = ?, expires_at = ? WHERE id = ?',
    [tokenHash, expiresAt, pending.id]
  );

  const mailResult = await sendVerificationEmail(c, {
    toEmail: pending.email,
    toName: pending.name,
    token: verifyToken
  });

  if (!mailResult.sent) {
    return c.json({ detail: mailResult.error || 'Failed to send verification email.' }, 400);
  }

  return c.json({
    pendingVerification: true,
    email: pending.email,
    delivery: mailResult.provider,
    detail: `A fresh verification link has been sent to ${pending.email}.`
  });
});

// GET /api/auth/me (Strictly authenticated via signed token)
authRoutes.get('/me', requireAuth, async (c) => {
  const user = c.get('user');
  return c.json(formatUser(user));
});

// PUT /api/auth/profile (Update current user's profile & uploaded avatar)
authRoutes.put('/profile', requireAuth, async (c) => {
  const db = getDb(c);
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));

  const nextName = typeof body.name === 'string' && body.name.trim().length >= 2
    ? cleanStr(body.name, 120)
    : user.name;
  const nextPhone = body.phone !== undefined ? cleanStr(body.phone, 40) : user.phone;
  const nextLocation = body.location !== undefined ? cleanStr(body.location, 160) : user.location;
  const nextRoleTitle = (body.roleTitle || body.role_title) !== undefined
    ? cleanStr(body.roleTitle || body.role_title, 100)
    : user.role_title;
  const nextCurrency = body.currency !== undefined
    ? (['NGN', 'USD', 'GHS', 'KES', 'RWF', 'GBP', 'EUR'].includes(String(body.currency).toUpperCase())
        ? String(body.currency).toUpperCase()
        : user.currency)
    : user.currency;
  const nextBio = body.bio !== undefined ? cleanStr(body.bio, 800) : user.bio;

  let nextAvatar = user.avatar;
  if (body.avatar !== undefined) {
    if (body.avatar === '') {
      nextAvatar = '';
    } else {
      const checked = safeImageUrl(body.avatar);
      if (!checked) {
        return c.json({ detail: 'Invalid profile picture format' }, 400);
      }
      nextAvatar = checked;
    }
  }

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
  } catch {
    // Non-blocking sync
  }

  return c.json(formatUser(updated));
});

// POST /api/auth/change-password (Authenticated password rotation)
authRoutes.post('/change-password', requireAuth, async (c) => {
  const db = getDb(c);
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
  const newPassword = typeof body.newPassword === 'string' ? body.newPassword : '';

  if (!currentPassword || !newPassword) {
    return c.json({ detail: 'Current password and new password are required' }, 400);
  }

  const matches = await verifyPassword(currentPassword, user.password);
  if (!matches) {
    return c.json({ detail: 'Current password is incorrect' }, 401);
  }

  const pwError = validatePassword(newPassword);
  if (pwError) {
    return c.json({ detail: pwError }, 400);
  }

  const nextHash = await hashPassword(newPassword);
  await db.execute('UPDATE users SET password = ? WHERE id = ?', [nextHash, user.id]);
  await logAdminAction(c, `User changed account password: ${user.email}`, user.name);

  return c.json({ success: true, detail: 'Password updated successfully' });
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
    isApproved: !!row.is_approved,
    emailVerified: row.email_verified !== 0
  };
}
