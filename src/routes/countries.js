import { Hono } from 'hono';
import { getDb } from '../db.js';
import { requireAuth, requireAdmin, logAdminAction } from '../middleware/auth.js';
import { cleanStr, safeImageUrl, safeHttpUrl, validateEmail, rateLimit, clientIp } from '../security.js';

export const countryRoutes = new Hono();

function parseJsonSafe(str, fallback) {
  try {
    return str ? JSON.parse(str) : fallback;
  } catch {
    return fallback;
  }
}

function isPlotOwnerOrAdmin(user, plot) {
  if (!user || !plot) return false;
  if (user.role === 'admin') return true;
  const owner = (plot.owner_username || '').trim().toLowerCase();
  if (!owner) return false;
  return (
    owner === (user.email || '').trim().toLowerCase() ||
    owner === (user.name || '').trim().toLowerCase() ||
    owner === (user.id || '').trim().toLowerCase()
  );
}

function sanitizePhotos(photos) {
  if (!Array.isArray(photos)) return [];
  return photos
    .slice(0, 10)
    .map(p => {
      if (typeof p === 'string') {
        const url = safeImageUrl(p);
        return url ? { img: url, caption: '' } : null;
      }
      if (p && typeof p === 'object') {
        const url = safeImageUrl(p.img || '');
        if (!url) return null;
        return {
          img: url,
          caption: cleanStr(p.caption, 140),
          rotate: Number(p.rotate) || 0,
          scale: Number(p.scale) || 1
        };
      }
      return null;
    })
    .filter(Boolean);
}

// GET /api/countries & /api
const handleGetCountries = async (c) => {
  const db = getDb(c);
  const countries = await db.query('SELECT * FROM countries ORDER BY name ASC');
  const plots = await db.query('SELECT * FROM plots ORDER BY created_at DESC');

  const plotsByCountry = {};
  for (const plot of plots) {
    if (!plotsByCountry[plot.country_id]) plotsByCountry[plot.country_id] = [];
    plotsByCountry[plot.country_id].push({
      id: plot.id,
      title: plot.title,
      size: plot.size,
      price: plot.price,
      neighborhood: plot.neighborhood,
      owner: plot.owner_username,
      owner_username: plot.owner_username,
      photos: parseJsonSafe(plot.photos_json, []),
      virtualTourUrl: plot.virtual_tour_url || '',
      isHidden: !!plot.is_hidden,
      views: Number(plot.views_count) || 0
    });
  }

  const result = countries.map(country => ({
    id: country.id,
    name: country.name,
    flag: country.flag,
    motto: country.motto,
    desc: country.desc,
    videoUrl: country.video_url,
    accent: country.accent,
    highlights: parseJsonSafe(country.highlights_json, []),
    potentialNeighborhoods: parseJsonSafe(country.potential_neighborhoods_json, []),
    cultureInfo: parseJsonSafe(country.culture_info_json, {}),
    isHidden: !!country.is_hidden,
    plots: plotsByCountry[country.id] || []
  }));

  return c.json(result);
};

countryRoutes.get('/', handleGetCountries);
countryRoutes.get('/countries', handleGetCountries);

// POST /api/countries (Admin Adds New Country)
const handlePostCountry = async (c) => {
  const db = getDb(c);
  const body = await c.req.json().catch(() => ({}));
  const adminName = c.get('user')?.name || 'Super Admin';

  const name = cleanStr(body.name, 80) || 'New Country';
  const id = (cleanStr(body.id, 20) || name).toLowerCase().replace(/[^a-z0-9]/g, '-').slice(0, 10) || `c-${Date.now()}`;
  const flag = cleanStr(body.flag, 16) || '🌍';

  await db.execute(
    `INSERT INTO countries (id, name, flag, motto, desc, video_url, accent, highlights_json, potential_neighborhoods_json, culture_info_json, is_hidden)
     VALUES (?, ?, ?, ?, ?, ?, ?, '[]', '[]', '{}', 0)`,
    [
      id,
      name,
      flag,
      cleanStr(body.motto, 200) || `Explore Prime Land & Real Estate in ${name}`,
      cleanStr(body.desc, 1000) || `Verified land plots, residential apartments, and commercial parcels across ${name}.`,
      safeHttpUrl(body.videoUrl || '') || 'https://assets.mixkit.co/videos/preview/mixkit-aerial-view-of-city-traffic-and-buildings-4672-large.mp4',
      cleanStr(body.accent, 20) || '#1A3E26'
    ]
  );

  await logAdminAction(c, `Added new country "${name}" (${id})`, adminName);

  const created = await db.queryOne('SELECT * FROM countries WHERE id = ?', [id]);
  return c.json({
    id: created.id,
    name: created.name,
    flag: created.flag,
    motto: created.motto,
    desc: created.desc,
    videoUrl: created.video_url,
    accent: created.accent,
    highlights: [],
    potentialNeighborhoods: [],
    cultureInfo: {},
    plots: []
  }, 201);
};

countryRoutes.post('/', requireAdmin, handlePostCountry);
countryRoutes.post('/countries', requireAdmin, handlePostCountry);

// PUT /api/countries/:countryId
countryRoutes.put('/:countryId', requireAdmin, async (c) => {
  const db = getDb(c);
  const countryId = cleanStr(c.req.param('countryId'), 40);
  const body = await c.req.json().catch(() => ({}));
  const adminName = c.get('user')?.name || 'Super Admin';

  await db.execute(
    `UPDATE countries SET
      motto = COALESCE(?, motto),
      desc = COALESCE(?, desc),
      video_url = COALESCE(?, video_url),
      accent = COALESCE(?, accent),
      highlights_json = COALESCE(?, highlights_json),
      potential_neighborhoods_json = COALESCE(?, potential_neighborhoods_json),
      culture_info_json = COALESCE(?, culture_info_json)
    WHERE id = ?`,
    [
      body.motto !== undefined ? cleanStr(body.motto, 200) : null,
      body.desc !== undefined ? cleanStr(body.desc, 1000) : null,
      body.videoUrl !== undefined ? safeHttpUrl(body.videoUrl) : null,
      body.accent !== undefined ? cleanStr(body.accent, 20) : null,
      Array.isArray(body.highlights) ? JSON.stringify(body.highlights.slice(0, 20).map(h => cleanStr(h, 200))) : null,
      Array.isArray(body.potentialNeighborhoods) ? JSON.stringify(body.potentialNeighborhoods.slice(0, 20)) : null,
      body.cultureInfo && typeof body.cultureInfo === 'object' ? JSON.stringify(body.cultureInfo) : null,
      countryId
    ]
  );

  await logAdminAction(c, `Updated specifications for country ${countryId}`, adminName);

  const updated = await db.queryOne('SELECT * FROM countries WHERE id = ?', [countryId]);
  return c.json(updated);
});

// POST /api/plots (Authenticated landowners/admins only)
countryRoutes.post('/plots', requireAuth, async (c) => {
  const db = getDb(c);
  const user = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const ownerUsername = user.email || user.name;

  const id = `plot-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const rawCountryId = cleanStr(body.country_id || 'ng', 60);
  const countryId = rawCountryId.toLowerCase().replace(/[^a-z0-9]/g, '-').slice(0, 10) || 'ng';

  const countryCheck = await db.queryOne('SELECT id FROM countries WHERE id = ?', [countryId]);
  if (!countryCheck) {
    const countryName = rawCountryId.length > 2 ? rawCountryId : (countryId === 'ng' ? 'Nigeria' : countryId.toUpperCase());
    await db.execute(
      `INSERT INTO countries (id, name, flag, motto, desc, video_url, accent, highlights_json, potential_neighborhoods_json, culture_info_json, is_hidden)
       VALUES (?, ?, '🌍', 'Prime Real Estate & Plots', 'Verified prime land and residential parcels.', 'https://assets.mixkit.co/videos/preview/mixkit-aerial-view-of-city-traffic-and-buildings-4672-large.mp4', '#1A3E26', '[]', '[]', '{}', 0)`,
      [countryId, countryName]
    );
  }

  const sanitizedPhotos = sanitizePhotos(body.photos);
  const virtualTourUrl = safeHttpUrl(body.virtualTourUrl || '');

  await db.execute(
    `INSERT INTO plots (id, country_id, title, size, price, neighborhood, owner_username, photos_json, virtual_tour_url, is_hidden, views_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`,
    [
      id,
      countryId,
      cleanStr(body.title, 180) || 'Untitled Plot',
      cleanStr(body.size, 80) || '600 SQM',
      cleanStr(body.price, 60) || '25000',
      cleanStr(body.neighborhood, 1500) || 'Prime Corridor',
      ownerUsername,
      JSON.stringify(sanitizedPhotos),
      virtualTourUrl
    ]
  );

  const created = await db.queryOne('SELECT * FROM plots WHERE id = ?', [id]);
  return c.json({
    id: created.id,
    country_id: created.country_id,
    title: created.title,
    size: created.size,
    price: created.price,
    neighborhood: created.neighborhood,
    owner: created.owner_username,
    photos: parseJsonSafe(created.photos_json, []),
    virtualTourUrl: created.virtual_tour_url || ''
  }, 201);
});

// PUT /api/plots/:plotId (Owner or Admin only)
countryRoutes.put('/plots/:plotId', requireAuth, async (c) => {
  const db = getDb(c);
  const user = c.get('user');
  const plotId = cleanStr(c.req.param('plotId'), 120);
  const body = await c.req.json().catch(() => ({}));

  const existing = await db.queryOne('SELECT * FROM plots WHERE id = ?', [plotId]);
  if (!existing) return c.json({ error: 'Plot not found' }, 404);
  if (!isPlotOwnerOrAdmin(user, existing)) {
    return c.json({ error: 'Forbidden', detail: 'You can only modify your own plot listings' }, 403);
  }

  await db.execute(
    `UPDATE plots SET
      title = COALESCE(?, title),
      size = COALESCE(?, size),
      price = COALESCE(?, price),
      neighborhood = COALESCE(?, neighborhood),
      photos_json = COALESCE(?, photos_json),
      virtual_tour_url = COALESCE(?, virtual_tour_url)
    WHERE id = ?`,
    [
      body.title !== undefined ? cleanStr(body.title, 180) : null,
      body.size !== undefined ? cleanStr(body.size, 80) : null,
      body.price !== undefined ? cleanStr(body.price, 60) : null,
      body.neighborhood !== undefined ? cleanStr(body.neighborhood, 1500) : null,
      body.photos ? JSON.stringify(sanitizePhotos(body.photos)) : null,
      body.virtualTourUrl !== undefined ? (body.virtualTourUrl === '' ? '' : safeHttpUrl(body.virtualTourUrl)) : null,
      plotId
    ]
  );

  const updated = await db.queryOne('SELECT * FROM plots WHERE id = ?', [plotId]);
  return c.json({
    id: updated.id,
    title: updated.title,
    size: updated.size,
    price: updated.price,
    neighborhood: updated.neighborhood,
    photos: parseJsonSafe(updated.photos_json, []),
    virtualTourUrl: updated.virtual_tour_url || ''
  });
});

// DELETE /api/plots/:plotId (Owner or Admin only)
countryRoutes.delete('/plots/:plotId', requireAuth, async (c) => {
  const db = getDb(c);
  const user = c.get('user');
  const plotId = cleanStr(c.req.param('plotId'), 120);

  const existing = await db.queryOne('SELECT * FROM plots WHERE id = ?', [plotId]);
  if (!existing) return c.json({ error: 'Plot not found' }, 404);
  if (!isPlotOwnerOrAdmin(user, existing)) {
    return c.json({ error: 'Forbidden', detail: 'You can only delete your own plot listings' }, 403);
  }

  await db.execute('DELETE FROM plots WHERE id = ?', [plotId]);
  return c.json({ status: 'success', plotId });
});

// POST /api/plots/:plotId/view
countryRoutes.post('/plots/:plotId/view', async (c) => {
  const db = getDb(c);
  const plotId = cleanStr(c.req.param('plotId'), 120);
  await db.execute('UPDATE plots SET views_count = views_count + 1 WHERE id = ?', [plotId]);
  return c.json({ success: true, plotId });
});

// POST /api/inquiries (Rate-limited + Email verified)
countryRoutes.post('/inquiries', async (c) => {
  const db = getDb(c);
  const ip = clientIp(c);
  const rl = rateLimit(`inquiry:${ip}`, 15, 10 * 60 * 1000);
  if (!rl.allowed) {
    return c.json({ detail: 'Too many inquiries submitted. Please wait a few minutes.' }, 429);
  }

  const body = await c.req.json().catch(() => ({}));
  const fullName = cleanStr(body.fullName || body.name, 120);
  if (!fullName) {
    return c.json({ detail: 'Full name is required' }, 400);
  }

  const emailCheck = await validateEmail(body.email, c?.env);
  if (!emailCheck.valid) {
    return c.json({ detail: emailCheck.reason }, 400);
  }

  const plotId = cleanStr(body.plot_id || body.plotId, 120);
  const phone = cleanStr(body.phone, 40);
  const currentCity = cleanStr(body.currentCity, 120);
  const message = cleanStr(body.message, 2000);
  const type = cleanStr(body.type, 40) || 'direct';
  const timestamp = new Date().toISOString();

  const inqId = `inq-${Math.floor(100000 + Math.random() * 900000)}`;
  await db.execute(
    `INSERT INTO inquiries (id, plot_id, full_name, email, phone, current_city, message, type, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [inqId, plotId, fullName, emailCheck.normalized, phone, currentCity, message, type, timestamp]
  );

  if (plotId) {
    await db.execute('UPDATE listings SET inquiries_count = inquiries_count + 1 WHERE id = ?', [plotId]);
  }

  return c.json({
    id: inqId,
    plotId,
    fullName,
    email: emailCheck.normalized,
    phone,
    currentCity,
    message,
    type,
    timestamp
  }, 201);
});

// GET /api/stats/dashboard (Authenticated & scoped to owner unless Admin)
countryRoutes.get('/stats/dashboard', requireAuth, async (c) => {
  const db = getDb(c);
  const user = c.get('user');
  const isAdmin = user.role === 'admin';

  const listings = isAdmin
    ? await db.query('SELECT * FROM listings')
    : await db.query('SELECT * FROM listings WHERE LOWER(posted_by) = LOWER(?) OR LOWER(posted_by) = LOWER(?)', [user.name, user.email]);

  const plots = isAdmin
    ? await db.query('SELECT * FROM plots')
    : await db.query('SELECT * FROM plots WHERE LOWER(owner_username) = LOWER(?) OR LOWER(owner_username) = LOWER(?)', [user.email, user.name]);

  const ownedIds = new Set([...listings.map(l => l.id), ...plots.map(p => p.id)]);
  const allInquiries = await db.query('SELECT * FROM inquiries ORDER BY created_at DESC');
  const inquiries = isAdmin ? allInquiries : allInquiries.filter(inq => ownedIds.has(inq.plot_id));

  let totalViews = 0;
  for (const l of listings) totalViews += Number(l.views_count) || 0;
  for (const p of plots) totalViews += Number(p.views_count) || 0;

  const totalInquiries = inquiries.length;
  const conversionRate = totalViews > 0 ? ((totalInquiries / totalViews) * 100).toFixed(1) : '0.0';

  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const viewsChart = days.map((day, idx) => ({
    day,
    count: idx === 5 ? Math.round(totalViews * 0.35) : Math.round(totalViews * 0.1),
    active: idx === 6
  }));

  const leads = inquiries.slice(0, 10).map(inq => ({
    id: inq.id,
    fullName: inq.full_name,
    email: inq.email,
    phone: inq.phone,
    currentCity: inq.current_city,
    message: inq.message,
    type: inq.type,
    timestamp: inq.timestamp || inq.created_at,
    plotTitle: 'Verified Listing Parcel',
    plotId: inq.plot_id
  }));

  return c.json({
    totalViews,
    totalInquiries,
    conversionRate,
    leads,
    viewsChart
  });
});
