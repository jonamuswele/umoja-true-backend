import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { ensureDbInitialized } from './db.js';
import { authMiddleware } from './middleware/auth.js';
import { authRoutes } from './routes/auth.js';
import { listingRoutes } from './routes/listings.js';
import { serviceRoutes } from './routes/services.js';
import { messageRoutes } from './routes/messages.js';
import { notificationRoutes } from './routes/notifications.js';
import { adminRoutes } from './routes/admin.js';
import { countryRoutes } from './routes/countries.js';

const app = new Hono();

function isAllowedOrigin(origin, env) {
  if (!origin) return '';
  try {
    const u = new URL(origin);
    // Allow local development servers
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') {
      return origin;
    }
    // Allow configured production origins (comma-separated)
    const configured = (env?.ALLOWED_ORIGINS || (typeof process !== 'undefined' ? process.env?.ALLOWED_ORIGINS : '') || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (configured.includes(origin)) return origin;

    // Allow Umoja Cloudflare Pages / custom domain deployments
    if (u.protocol === 'https:' && (u.hostname.endsWith('.pages.dev') || u.hostname.endsWith('umojaterra.com'))) {
      return origin;
    }
  } catch {
    return '';
  }
  return '';
}

// Security Headers Middleware
app.use('*', async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(self)');
  c.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
});

// Strict CORS Policy (never reflects arbitrary third-party origins with credentials)
app.use(
  '*',
  cors({
    origin: (origin, c) => isAllowedOrigin(origin, c?.env),
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
    allowHeaders: ['Content-Type', 'Authorization'],
    exposeHeaders: ['Content-Length', 'X-Request-Id'],
    maxAge: 86400,
    credentials: true
  })
);

// Auto-initialize Cloudflare D1 tables & data if needed
app.use('*', async (c, next) => {
  await ensureDbInitialized(c);
  await next();
});

// Global Security & Signed-Token Authentication Middleware
app.use('*', authMiddleware);

// Health Check Endpoint
app.get('/api/health', (c) => {
  return c.json({
    status: 'healthy',
    platform: 'Umoja Terra Infrastructure Platform API',
    engine: 'Hono on Cloudflare / Node',
    timestamp: new Date().toISOString()
  });
});

// Mount Routes
app.route('/api/auth', authRoutes);
app.route('/api/listings', listingRoutes);
app.route('/api/services', serviceRoutes);
app.route('/api/messages', messageRoutes);
app.route('/api/notifications', notificationRoutes);
app.route('/api/admin', adminRoutes);
app.route('/api', countryRoutes);

// 404 handler
app.notFound((c) => {
  return c.json({ error: 'Endpoint not found' }, 404);
});

// Error handler (never leaks internal stack traces or SQL details)
app.onError((err, c) => {
  console.error('Unhandled API Error:', err);
  return c.json({ error: 'Internal Server Error', detail: 'An unexpected server error occurred.' }, 500);
});

export default app;
