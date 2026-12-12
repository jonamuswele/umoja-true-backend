import { Hono } from 'hono';
import { getDb } from '../db.js';
import { requireAuth } from '../middleware/auth.js';
import { cleanStr, safeImageUrl } from '../security.js';

export const messageRoutes = new Hono();

// Require signed authentication token on all message routes
messageRoutes.use('*', requireAuth);

function canAccessThread(user, thread) {
  if (!user || !thread) return false;
  if (user.role === 'admin') return true;
  const uid = (thread.user_id || '').trim().toLowerCase();
  const contact = (thread.contact_name || '').trim().toLowerCase();
  const myId = (user.id || '').trim().toLowerCase();
  const myEmail = (user.email || '').trim().toLowerCase();
  const myName = (user.name || '').trim().toLowerCase();
  return (
    uid === myId ||
    uid === myEmail ||
    uid === myName ||
    contact === myEmail ||
    contact === myName
  );
}

async function buildUserAvatarMap(db) {
  try {
    const users = await db.query('SELECT name, email, avatar FROM users WHERE avatar IS NOT NULL AND avatar != ""');
    const map = {};
    for (const u of users) {
      if (u.name) map[u.name.trim().toLowerCase()] = u.avatar;
      if (u.email) map[u.email.trim().toLowerCase()] = u.avatar;
    }
    return map;
  } catch {
    return {};
  }
}

// GET /api/messages/threads (Scoped to authenticated user)
messageRoutes.get('/threads', async (c) => {
  const db = getDb(c);
  const user = c.get('user');

  const threads = user.role === 'admin'
    ? await db.query('SELECT * FROM message_threads ORDER BY updated_at DESC')
    : await db.query(
        `SELECT * FROM message_threads
         WHERE user_id = ? OR LOWER(user_id) = LOWER(?) OR LOWER(user_id) = LOWER(?)
            OR LOWER(contact_name) = LOWER(?) OR LOWER(contact_name) = LOWER(?)
         ORDER BY updated_at DESC`,
        [user.id, user.email, user.name, user.name, user.email]
      );

  const threadIds = new Set(threads.map(t => t.id));
  const allMessages = threads.length > 0
    ? await db.query('SELECT * FROM messages ORDER BY created_at ASC')
    : [];
  const avatarMap = await buildUserAvatarMap(db);

  const msgsByThread = {};
  for (const msg of allMessages) {
    if (!threadIds.has(msg.thread_id)) continue;
    if (!msgsByThread[msg.thread_id]) msgsByThread[msg.thread_id] = [];
    msgsByThread[msg.thread_id].push({
      id: msg.id,
      sender: msg.sender,
      text: msg.text,
      time: formatTime(msg.created_at)
    });
  }

  const result = threads.map(t => ({
    id: t.id,
    contactName: t.contact_name,
    contactAvatar: t.contact_avatar || avatarMap[(t.contact_name || '').trim().toLowerCase()] || '',
    contactRole: t.contact_role || 'Property Owner Representative',
    propertyTitle: t.property_title || 'Verified Property',
    unreadCount: Number(t.unread_count) || 0,
    time: t.time || 'Just now',
    messages: msgsByThread[t.id] || []
  }));

  return c.json(result);
});

// GET /api/messages/threads/:id
messageRoutes.get('/threads/:id', async (c) => {
  const db = getDb(c);
  const user = c.get('user');
  const id = cleanStr(c.req.param('id'), 120);
  const thread = await db.queryOne('SELECT * FROM message_threads WHERE id = ?', [id]);
  if (!thread || !canAccessThread(user, thread)) {
    return c.json({ error: 'Thread not found' }, 404);
  }

  const messages = await db.query('SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC', [id]);
  const avatarMap = await buildUserAvatarMap(db);

  return c.json({
    id: thread.id,
    contactName: thread.contact_name,
    contactAvatar: thread.contact_avatar || avatarMap[(thread.contact_name || '').trim().toLowerCase()] || '',
    contactRole: thread.contact_role,
    propertyTitle: thread.property_title,
    unreadCount: Number(thread.unread_count) || 0,
    time: thread.time,
    messages: messages.map(m => ({
      id: m.id,
      sender: m.sender,
      text: m.text,
      time: formatTime(m.created_at)
    }))
  });
});

// POST /api/messages/threads (Ensure or create thread for owner)
messageRoutes.post('/threads', async (c) => {
  const db = getDb(c);
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));

  const ownerName = cleanStr(body.ownerName || body.contactName, 120) || 'Property Owner';
  const propertyTitle = cleanStr(body.propertyTitle || body.title, 180) || 'Verified Property';
  const requestedId = cleanStr(body.ownerThreadId || body.id, 120);
  const threadId = requestedId || `thread-owner-${Date.now()}`;

  let existing = await db.queryOne(
    'SELECT * FROM message_threads WHERE (user_id = ? AND contact_name = ? AND property_title = ?) OR (id = ? AND user_id = ?)',
    [user.id, ownerName, propertyTitle, threadId, user.id]
  );

  if (!existing) {
    const newId = (await db.queryOne('SELECT id FROM message_threads WHERE id = ?', [threadId]))
      ? `thread-${user.id}-${Date.now()}`
      : threadId;

    await db.execute(
      `INSERT INTO message_threads (id, user_id, contact_name, contact_avatar, contact_role, property_title, unread_count, time)
       VALUES (?, ?, ?, ?, ?, ?, 0, 'Just now')`,
      [
        newId,
        user.id,
        ownerName,
        safeImageUrl(body.ownerAvatar || body.contactAvatar || ''),
        cleanStr(body.ownerRole || body.contactRole, 100) || 'Verified Property Owner',
        propertyTitle
      ]
    );

    const welcomeId = `msg-welcome-${Date.now()}`;
    await db.execute(
      `INSERT INTO messages (id, thread_id, sender, text) VALUES (?, ?, 'other', ?)`,
      [
        welcomeId,
        newId,
        `Hello! I am the verified owner of "${propertyTitle}". Thank you for showing interest! Feel free to ask about inspections, title documentation, or offers.`
      ]
    );

    existing = await db.queryOne('SELECT * FROM message_threads WHERE id = ?', [newId]);
  }

  return c.json({ threadId: existing.id, thread: existing });
});

// POST /api/messages/threads/:id/messages (Send message to thread)
messageRoutes.post('/threads/:id/messages', async (c) => {
  const db = getDb(c);
  const user = c.get('user');
  const threadId = cleanStr(c.req.param('id'), 120);
  const body = await c.req.json().catch(() => ({}));
  const text = cleanStr(body.text, 4000);

  if (!text) return c.json({ error: 'Message text cannot be empty' }, 400);

  let thread = await db.queryOne('SELECT * FROM message_threads WHERE id = ?', [threadId]);
  if (!thread) {
    await db.execute(
      `INSERT INTO message_threads (id, user_id, contact_name, contact_avatar, contact_role, property_title, unread_count, time)
       VALUES (?, ?, ?, ?, ?, ?, 0, 'Just now')`,
      [
        threadId,
        user.id,
        cleanStr(body.contactName, 120) || 'Property Representative',
        safeImageUrl(body.contactAvatar || ''),
        cleanStr(body.contactRole, 100) || 'Verified Specialist',
        cleanStr(body.propertyTitle, 180) || 'Verified Property'
      ]
    );
    thread = await db.queryOne('SELECT * FROM message_threads WHERE id = ?', [threadId]);
  } else if (!canAccessThread(user, thread)) {
    return c.json({ error: 'Forbidden', detail: 'Access denied to this conversation' }, 403);
  }

  const sender = body.sender === 'other' && user.role === 'admin' ? 'other' : 'me';
  const msgId = `msg-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

  await db.execute(
    'INSERT INTO messages (id, thread_id, sender, text) VALUES (?, ?, ?, ?)',
    [msgId, threadId, sender, text]
  );

  await db.execute(
    'UPDATE message_threads SET time = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
    ['Just now', threadId]
  );

  let autoReply = null;
  if (sender === 'me' && body.simulateReply !== false) {
    const autoResponses = [
      "Noted with thanks! Our verification officer is on it.",
      "Received! We are coordinating the site inspection team right away.",
      "Perfect. I will update the official Umoja documentation and keep you posted.",
      "Great, thank you for the confirmation. Look forward to assisting you."
    ];
    const replyText = autoResponses[Math.floor(Math.random() * autoResponses.length)];
    const replyId = `msg-auto-${Date.now() + 1}`;

    await db.execute(
      "INSERT INTO messages (id, thread_id, sender, text) VALUES (?, ?, 'other', ?)",
      [replyId, threadId, replyText]
    );
    autoReply = {
      id: replyId,
      sender: 'other',
      text: replyText,
      time: 'Just now'
    };
  }

  const allMessages = await db.query('SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC', [threadId]);

  return c.json({
    status: 'sent',
    message: { id: msgId, sender, text, time: 'Just now' },
    autoReply,
    threadMessages: allMessages.map(m => ({
      id: m.id,
      sender: m.sender,
      text: m.text,
      time: formatTime(m.created_at)
    }))
  });
});

// POST /api/messages/threads/:id/read (Mark thread read)
messageRoutes.post('/threads/:id/read', async (c) => {
  const db = getDb(c);
  const user = c.get('user');
  const threadId = cleanStr(c.req.param('id'), 120);
  const thread = await db.queryOne('SELECT * FROM message_threads WHERE id = ?', [threadId]);
  if (!thread || !canAccessThread(user, thread)) {
    return c.json({ error: 'Thread not found' }, 404);
  }
  await db.execute('UPDATE message_threads SET unread_count = 0 WHERE id = ?', [threadId]);
  return c.json({ success: true, threadId });
});

function formatTime(timestamp) {
  if (!timestamp) return 'Just now';
  return 'Just now';
}
