import { Hono } from 'hono';
import { getDb } from '../db.js';
import { requireAuth, requireAdmin, logAdminAction } from '../middleware/auth.js';
import { cleanStr, safeImageUrl, safeHttpUrl, safeVideoUrl } from '../security.js';

export const listingRoutes = new Hono();

function parseJsonSafe(str, fallback) {
  try {
    return str ? JSON.parse(str) : fallback;
  } catch {
    return fallback;
  }
}

function isListingOwnerOrAdmin(user, row) {
  if (!user || !row) return false;
  if (user.role === 'admin') return true;
  const owner = (row.posted_by || '').trim().toLowerCase();
  if (!owner) return false;
  return (
    owner === (user.name || '').trim().toLowerCase() ||
    owner === (user.email || '').trim().toLowerCase() ||
    owner === (user.id || '').trim().toLowerCase()
  );
}

function formatListing(row, avatarMap = {}) {
  if (!row) return null;
  const parsedImages = parseJsonSafe(row.images_json, []);
  const postedByKey = (row.posted_by || '').trim().toLowerCase();
  const resolvedAvatar = row.posted_by_avatar || avatarMap[postedByKey] || '';
  return {
    id: row.id,
    categoryType: row.category_type,
    title: row.title,
    type: row.type,
    listingType: row.listing_type,
    location: row.location,
    price: Number(row.price) || 0,
    pricePeriod: row.price_period,
    plotSize: row.plot_size,
    topography: row.topography,
    titleType: row.title_type,
    zoning: row.zoning,
    beaconNumber: row.beacon_number,
    bedrooms: row.bedrooms !== null ? Number(row.bedrooms) : null,
    bathrooms: row.bathrooms !== null ? Number(row.bathrooms) : null,
    furnishing: row.furnishing,
    amenities: parseJsonSafe(row.amenities_json, []),
    images: parsedImages,
    image: row.image || (parsedImages[0] || ''),
    videoUrl: row.video_url || '',
    virtualTourUrl: row.virtual_tour_url || '',
    description: row.description || '',
    contactPhone: row.contact_phone || '',
    postedBy: row.posted_by || 'Verified Member',
    postedByRole: row.posted_by_role || 'Member',
    postedByAvatar: resolvedAvatar,
    status: row.status || 'Active',
    suspensionReason: row.suspension_reason,
    viewsCount: Number(row.views_count) || 0,
    inquiriesCount: Number(row.inquiries_count) || 0,
    inquiryThreadIds: [],
    datePosted: row.date_posted || 'Recently'
  };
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

// GET /api/listings (Verified identity from signed token, never from spoofable headers)
listingRoutes.get('/', async (c) => {
  const db = getDb(c);
  const user = c.get('user');

  let rows;
  if (user?.role === 'admin') {
    rows = await db.query('SELECT * FROM listings ORDER BY created_at DESC');
  } else if (user) {
    rows = await db.query(
      "SELECT * FROM listings WHERE status = 'Active' OR LOWER(posted_by) = LOWER(?) OR LOWER(posted_by) = LOWER(?) ORDER BY created_at DESC",
      [user.name, user.email]
    );
  } else {
    rows = await db.query("SELECT * FROM listings WHERE status = 'Active' ORDER BY created_at DESC");
  }

  const avatarMap = await buildUserAvatarMap(db);
  return c.json(rows.map(r => formatListing(r, avatarMap)));
});

// GET /api/listings/:id
listingRoutes.get('/:id', async (c) => {
  const db = getDb(c);
  const user = c.get('user');
  const id = cleanStr(c.req.param('id'), 120);
  const row = await db.queryOne('SELECT * FROM listings WHERE id = ?', [id]);
  if (!row) return c.json({ error: 'Listing not found' }, 404);

  if (row.status !== 'Active' && !isListingOwnerOrAdmin(user, row)) {
    return c.json({ error: 'Listing not found' }, 404);
  }

  const avatarMap = await buildUserAvatarMap(db);
  return c.json(formatListing(row, avatarMap));
});

// POST /api/listings (Authenticated users only)
listingRoutes.post('/', requireAuth, async (c) => {
  const db = getDb(c);
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));

  const isAdmin = user.role === 'admin';
  const listingId = `listing-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const postedBy = user.name;
  const postedByRole = isAdmin ? 'Platform Administrator' : (user.role_title || 'Verified Member');
  const postedByAvatar = user.avatar || '';
  const status = isAdmin ? 'Active' : 'Pending';

  const rawImages = Array.isArray(body.images) ? body.images : (body.image ? [body.image] : []);
  const images = rawImages.slice(0, 12).map(img => safeImageUrl(img)).filter(Boolean);
  const coverImage = safeImageUrl(body.image || '') || images[0] || '';
  const videoUrl = safeVideoUrl(body.videoUrl || '');
  const virtualTourUrl = safeHttpUrl(body.virtualTourUrl || '');
  const amenities = Array.isArray(body.amenities)
    ? body.amenities.slice(0, 30).map(a => cleanStr(a, 80)).filter(Boolean)
    : [];

  const title = cleanStr(body.title, 180) || 'Untitled Property';
  const categoryType = body.categoryType === 'plot' ? 'plot' : 'apartment';

  await db.execute(
    `INSERT INTO listings (
      id, category_type, title, type, listing_type, location, price, price_period, 
      plot_size, topography, title_type, zoning, beacon_number, bedrooms, bathrooms, furnishing, 
      amenities_json, images_json, image, video_url, virtual_tour_url, description, contact_phone, 
      posted_by, posted_by_role, posted_by_avatar, status, views_count, inquiries_count, date_posted
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      listingId,
      categoryType,
      title,
      cleanStr(body.type, 80) || (categoryType === 'plot' ? 'Land Plot' : 'Apartment'),
      cleanStr(body.listingType, 40) || 'For Sale',
      cleanStr(body.location, 180) || 'Lagos, Nigeria',
      Math.max(0, Number(body.price) || 0),
      cleanStr(body.pricePeriod, 30) || 'total',
      body.plotSize ? cleanStr(body.plotSize, 80) : null,
      body.topography ? cleanStr(body.topography, 100) : null,
      body.titleType ? cleanStr(body.titleType, 120) : null,
      body.zoning ? cleanStr(body.zoning, 80) : null,
      body.beaconNumber ? cleanStr(body.beaconNumber, 80) : null,
      body.bedrooms !== undefined && body.bedrooms !== null ? Number(body.bedrooms) : null,
      body.bathrooms !== undefined && body.bathrooms !== null ? Number(body.bathrooms) : null,
      body.furnishing ? cleanStr(body.furnishing, 80) : null,
      JSON.stringify(amenities),
      JSON.stringify(images),
      coverImage,
      videoUrl,
      virtualTourUrl,
      cleanStr(body.description, 4000),
      cleanStr(body.contactPhone, 40),
      postedBy,
      postedByRole,
      postedByAvatar,
      status,
      1,
      0,
      'Just now'
    ]
  );

  if (!isAdmin) {
    const notifId = `notif-${Date.now()}`;
    await db.execute(
      `INSERT INTO notifications (id, user_id, title, message, category, read, time) 
       VALUES (?, ?, ?, ?, ?, 0, 'Just now')`,
      [
        notifId,
        user.id,
        'Listing Submitted for Verification',
        `"${title}" has been queued for admin verification and title check before going live.`,
        'inspection'
      ]
    );
    await logAdminAction(c, `New listing submitted by ${postedBy}: "${title}" (Pending Approval)`, 'System');
  } else {
    await logAdminAction(c, `Admin ${postedBy} published new live listing: "${title}"`, postedBy);
  }

  const created = await db.queryOne('SELECT * FROM listings WHERE id = ?', [listingId]);
  return c.json(formatListing(created), 201);
});

// PUT /api/listings/:id (Owner or Admin only)
listingRoutes.put('/:id', requireAuth, async (c) => {
  const db = getDb(c);
  const user = c.get('user');
  const id = cleanStr(c.req.param('id'), 120);
  const body = await c.req.json().catch(() => ({}));
  const existing = await db.queryOne('SELECT * FROM listings WHERE id = ?', [id]);
  if (!existing) return c.json({ error: 'Listing not found' }, 404);

  if (!isListingOwnerOrAdmin(user, existing)) {
    return c.json({ error: 'Forbidden', detail: 'You can only edit your own listings' }, 403);
  }

  const images = body.images !== undefined
    ? (Array.isArray(body.images) ? body.images : [body.images]).slice(0, 12).map(img => safeImageUrl(img)).filter(Boolean)
    : parseJsonSafe(existing.images_json, []);
  const amenities = body.amenities !== undefined
    ? (Array.isArray(body.amenities) ? body.amenities.slice(0, 30).map(a => cleanStr(a, 80)).filter(Boolean) : [])
    : parseJsonSafe(existing.amenities_json, []);

  const nextImage = body.image !== undefined ? (body.image === '' ? '' : safeImageUrl(body.image)) : null;
  const nextVideo = body.videoUrl !== undefined ? (body.videoUrl === '' ? '' : safeVideoUrl(body.videoUrl)) : null;
  const nextTour = body.virtualTourUrl !== undefined ? (body.virtualTourUrl === '' ? '' : safeHttpUrl(body.virtualTourUrl)) : null;

  await db.execute(
    `UPDATE listings SET 
      title = COALESCE(?, title),
      category_type = COALESCE(?, category_type),
      type = COALESCE(?, type),
      listing_type = COALESCE(?, listing_type),
      location = COALESCE(?, location),
      price = COALESCE(?, price),
      price_period = COALESCE(?, price_period),
      plot_size = COALESCE(?, plot_size),
      topography = COALESCE(?, topography),
      title_type = COALESCE(?, title_type),
      zoning = COALESCE(?, zoning),
      beacon_number = COALESCE(?, beacon_number),
      bedrooms = COALESCE(?, bedrooms),
      bathrooms = COALESCE(?, bathrooms),
      furnishing = COALESCE(?, furnishing),
      amenities_json = ?,
      images_json = ?,
      image = COALESCE(?, image),
      video_url = COALESCE(?, video_url),
      virtual_tour_url = COALESCE(?, virtual_tour_url),
      description = COALESCE(?, description),
      contact_phone = COALESCE(?, contact_phone),
      updated_at = CURRENT_TIMESTAMP
    WHERE id = ?`,
    [
      body.title !== undefined ? cleanStr(body.title, 180) : null,
      body.categoryType !== undefined ? (body.categoryType === 'plot' ? 'plot' : 'apartment') : null,
      body.type !== undefined ? cleanStr(body.type, 80) : null,
      body.listingType !== undefined ? cleanStr(body.listingType, 40) : null,
      body.location !== undefined ? cleanStr(body.location, 180) : null,
      body.price !== undefined ? Math.max(0, Number(body.price) || 0) : null,
      body.pricePeriod !== undefined ? cleanStr(body.pricePeriod, 30) : null,
      body.plotSize !== undefined ? cleanStr(body.plotSize, 80) : null,
      body.topography !== undefined ? cleanStr(body.topography, 100) : null,
      body.titleType !== undefined ? cleanStr(body.titleType, 120) : null,
      body.zoning !== undefined ? cleanStr(body.zoning, 80) : null,
      body.beaconNumber !== undefined ? cleanStr(body.beaconNumber, 80) : null,
      body.bedrooms !== undefined ? Number(body.bedrooms) : null,
      body.bathrooms !== undefined ? Number(body.bathrooms) : null,
      body.furnishing !== undefined ? cleanStr(body.furnishing, 80) : null,
      JSON.stringify(amenities),
      JSON.stringify(images),
      nextImage,
      nextVideo,
      nextTour,
      body.description !== undefined ? cleanStr(body.description, 4000) : null,
      body.contactPhone !== undefined ? cleanStr(body.contactPhone, 40) : null,
      id
    ]
  );

  const updated = await db.queryOne('SELECT * FROM listings WHERE id = ?', [id]);
  const avatarMap = await buildUserAvatarMap(db);
  return c.json(formatListing(updated, avatarMap));
});

// DELETE /api/listings/:id (Owner or Admin only)
listingRoutes.delete('/:id', requireAuth, async (c) => {
  const db = getDb(c);
  const user = c.get('user');
  const id = cleanStr(c.req.param('id'), 120);
  const existing = await db.queryOne('SELECT * FROM listings WHERE id = ?', [id]);
  if (!existing) return c.json({ error: 'Listing not found' }, 404);

  if (!isListingOwnerOrAdmin(user, existing)) {
    return c.json({ error: 'Forbidden', detail: 'You can only delete your own listings' }, 403);
  }

  await db.execute('DELETE FROM listings WHERE id = ?', [id]);
  await logAdminAction(c, `Deleted listing "${existing.title}" (${id})`, user.name);

  return c.json({ status: 'success', deletedId: id });
});

// POST /api/listings/:id/approve (Admin Only)
listingRoutes.post('/:id/approve', requireAdmin, async (c) => {
  const db = getDb(c);
  const id = cleanStr(c.req.param('id'), 120);
  const adminName = c.get('user')?.name || 'Super Admin';

  const listing = await db.queryOne('SELECT * FROM listings WHERE id = ?', [id]);
  if (!listing) return c.json({ error: 'Listing not found' }, 404);

  await db.execute(
    "UPDATE listings SET status = 'Active', suspension_reason = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    [id]
  );

  const notifId = `notif-${Date.now()}`;
  await db.execute(
    `INSERT INTO notifications (id, user_id, title, message, category, read, time) 
     VALUES (?, ?, ?, ?, ?, 0, 'Just now')`,
    [
      notifId,
      listing.posted_by,
      'Listing Approved & Live!',
      `Your listing "${listing.title}" was verified and approved by the platform administrator. It is now live on Umoja Terra.`,
      'legal'
    ]
  );

  await logAdminAction(c, `Approved listing "${listing.title}" (${id})`, adminName);

  const updated = await db.queryOne('SELECT * FROM listings WHERE id = ?', [id]);
  return c.json(formatListing(updated));
});

// POST /api/listings/:id/suspend (Admin Only)
listingRoutes.post('/:id/suspend', requireAdmin, async (c) => {
  const db = getDb(c);
  const id = cleanStr(c.req.param('id'), 120);
  const body = await c.req.json().catch(() => ({}));
  const adminName = c.get('user')?.name || 'Super Admin';
  const reason = cleanStr(body.reason, 400) || 'Cadastral title clarification required';

  const listing = await db.queryOne('SELECT * FROM listings WHERE id = ?', [id]);
  if (!listing) return c.json({ error: 'Listing not found' }, 404);

  await db.execute(
    "UPDATE listings SET status = 'Suspended', suspension_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    [reason, id]
  );

  const notifId = `notif-${Date.now()}`;
  await db.execute(
    `INSERT INTO notifications (id, user_id, title, message, category, read, time) 
     VALUES (?, ?, ?, ?, ?, 0, 'Just now')`,
    [
      notifId,
      listing.posted_by,
      'Listing Suspended by Admin',
      `Your listing "${listing.title}" was suspended. Reason: ${reason}`,
      'legal'
    ]
  );

  await logAdminAction(c, `Suspended listing "${listing.title}" - Reason: ${reason}`, adminName);

  const updated = await db.queryOne('SELECT * FROM listings WHERE id = ?', [id]);
  return c.json(formatListing(updated));
});

// POST /api/listings/:id/reactivate (Admin Only)
listingRoutes.post('/:id/reactivate', requireAdmin, async (c) => {
  const db = getDb(c);
  const id = cleanStr(c.req.param('id'), 120);
  const adminName = c.get('user')?.name || 'Super Admin';

  const listing = await db.queryOne('SELECT * FROM listings WHERE id = ?', [id]);
  if (!listing) return c.json({ error: 'Listing not found' }, 404);

  await db.execute(
    "UPDATE listings SET status = 'Active', suspension_reason = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    [id]
  );

  const notifId = `notif-${Date.now()}`;
  await db.execute(
    `INSERT INTO notifications (id, user_id, title, message, category, read, time) 
     VALUES (?, ?, ?, ?, ?, 0, 'Just now')`,
    [
      notifId,
      listing.posted_by,
      'Listing Re-activated',
      `Your listing "${listing.title}" has been restored to Active status by the administrator.`,
      'legal'
    ]
  );

  await logAdminAction(c, `Re-activated listing "${listing.title}"`, adminName);

  const updated = await db.queryOne('SELECT * FROM listings WHERE id = ?', [id]);
  return c.json(formatListing(updated));
});

// POST /api/listings/:id/view
listingRoutes.post('/:id/view', async (c) => {
  const db = getDb(c);
  const id = cleanStr(c.req.param('id'), 120);
  await db.execute('UPDATE listings SET views_count = views_count + 1 WHERE id = ?', [id]);
  return c.json({ success: true, id });
});
