import { Hono } from 'hono';
import { getDb } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { cleanStr } from '../security.js';

export const notificationRoutes = new Hono();

notificationRoutes.use('*', requireAuth);

// GET /api/notifications (Scoped to current user)
notificationRoutes.get('/', async (c) => {
  const db = getDb(c);
  const user = c.get('user');

  const rows = user.role === 'admin'
    ? await db.query('SELECT * FROM notifications ORDER BY created_at DESC')
    : await db.query(
        `SELECT * FROM notifications
         WHERE user_id = ? OR LOWER(user_id) = LOWER(?) OR LOWER(user_id) = LOWER(?)
         ORDER BY created_at DESC`,
        [user.id, user.email, user.name]
      );

  return c.json(rows.map(n => ({
    id: n.id,
    title: n.title,
    message: n.message,
    category: n.category || 'general',
    read: !!n.read,
    time: n.time || 'Just now'
  })));
});

// POST /api/notifications
notificationRoutes.post('/', async (c) => {
  const db = getDb(c);
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const id = `notif-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const targetUserId = user.role === 'admin' && body.userId ? cleanStr(body.userId, 120) : user.id;

  await db.execute(
    'INSERT INTO notifications (id, user_id, title, message, category, read, time) VALUES (?, ?, ?, ?, ?, 0, ?)',
    [
      id,
      targetUserId,
      cleanStr(body.title, 180) || 'Platform Notification',
      cleanStr(body.message, 1500),
      cleanStr(body.category, 40) || 'general',
      'Just now'
    ]
  );

  const created = await db.queryOne('SELECT * FROM notifications WHERE id = ?', [id]);
  return c.json({
    id: created.id,
    title: created.title,
    message: created.message,
    category: created.category,
    read: !!created.read,
    time: created.time
  }, 201);
});

// POST /api/notifications/:id/read
notificationRoutes.post('/:id/read', async (c) => {
  const db = getDb(c);
  const user = c.get('user');
  const id = cleanStr(c.req.param('id'), 120);

  if (user.role === 'admin') {
    await db.execute('UPDATE notifications SET read = 1 WHERE id = ?', [id]);
  } else {
    await db.execute(
      'UPDATE notifications SET read = 1 WHERE id = ? AND (user_id = ? OR LOWER(user_id) = LOWER(?) OR LOWER(user_id) = LOWER(?))',
      [id, user.id, user.email, user.name]
    );
  }
  return c.json({ success: true, id });
});

// POST /api/notifications/read-all
notificationRoutes.post('/read-all', async (c) => {
  const db = getDb(c);
  const user = c.get('user');

  if (user.role === 'admin') {
    await db.execute('UPDATE notifications SET read = 1');
  } else {
    await db.execute(
      'UPDATE notifications SET read = 1 WHERE user_id = ? OR LOWER(user_id) = LOWER(?) OR LOWER(user_id) = LOWER(?)',
      [user.id, user.email, user.name]
    );
  }
  return c.json({ success: true });
});
