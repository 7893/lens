import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { ApiBindings } from '@lens/shared';
import search from '../routes/search';
import images from '../routes/images';
import stats from '../routes/stats';
import suggest from '../routes/suggest';
import admin from '../routes/admin';
import internal from '../routes/internal';

export const app = new Hono<{ Bindings: ApiBindings }>();

const PROD_ALLOWED_ORIGINS = new Set(['https://lens.53.workers.dev']);
const DEV_ALLOWED_ORIGINS = new Set(['http://localhost:5173']);

// Security Headers Middleware
app.use('/*', async (c, next) => {
  await next();
  const applySecurityHeaders = (headers: Headers) => {
    headers.set('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('X-Frame-Options', 'DENY');
    headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  };
  try {
    applySecurityHeaders(c.res.headers);
  } catch {
    const headers = new Headers(c.res.headers);
    applySecurityHeaders(headers);
    c.res = new Response(c.res.body, {
      status: c.res.status,
      statusText: c.res.statusText,
      headers,
    });
  }
});

// CORS Middleware
app.use(
  '/*',
  cors({
    origin: (origin, c) => {
      const path = c.req.path;
      if (path.startsWith('/api/admin') || path.startsWith('/internal')) {
        return null;
      }
      if (PROD_ALLOWED_ORIGINS.has(origin)) {
        return origin;
      }
      if (c.env?.ENVIRONMENT !== 'production' && DEV_ALLOWED_ORIGINS.has(origin)) {
        return origin;
      }
      return null;
    },
    allowMethods: ['GET', 'POST'],
  }),
);

// Global Error Handler
app.onError((err, c) => {
  console.error('[HTTP_ERROR]', err);
  return c.json({ error: 'Internal Server Error' }, 500);
});

// Health check
app.get('/health', (c) => c.json({ status: 'healthy', name: 'lens' }));

// Public API Routes
app.route('/api/search', search);
app.route('/api/stats', stats);
app.route('/api/images', images);
app.route('/api/suggest', suggest);
app.route('/api/admin', admin);

// Internal Operations & Governance (Cloudflare Access protected)
app.route('/internal', internal);

// Direct Image Alias
app.route('/image', images);
