import { Hono } from 'hono';
import { ApiBindings, createTrace, Logger } from '@lens/shared';

const stats = new Hono<{ Bindings: ApiBindings }>();

stats.get('/', async (c) => {
  const cacheKey = 'stats:summary';
  const cached = await c.env.SETTINGS.get(cacheKey);
  if (cached) {
    try {
      return c.json(JSON.parse(cached));
    } catch {
      // Fall through to DB query if cached JSON is malformed
    }
  }

  const { results } = await c.env.DB.prepare(
    `SELECT 
      COUNT(*) as total,
      SUM(CASE WHEN ai_model = 'llama-4-scout' THEN 1 ELSE 0 END) as evolved,
      SUM(CASE WHEN created_at > strftime('%s','now')*1000 - 86400000 THEN 1 ELSE 0 END) as last_24h
    FROM images`,
  ).all();

  const row = results[0] as { total: number; evolved: number; last_24h: number };
  const data = {
    total: row.total,
    recent: row.last_24h,
    evolved: row.evolved,
  };

  c.executionCtx.waitUntil(c.env.SETTINGS.put(cacheKey, JSON.stringify(data), { expirationTtl: 60 }));
  return c.json(data);
});

stats.post('/track', async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return c.json({ error: 'Invalid JSON body' }, 400);
  }

  const { sessionId, action, query, photoId, timeToClickMs } = body as Record<string, unknown>;
  if (typeof sessionId !== 'string' || !sessionId.trim() || typeof action !== 'string' || !action.trim()) {
    return c.json({ error: 'Missing sessionId or action' }, 400);
  }
  if (sessionId.length > 128 || action.length > 64) {
    return c.json({ error: 'Invalid field length' }, 400);
  }
  if (query !== undefined && (typeof query !== 'string' || query.length > 200)) {
    return c.json({ error: 'Invalid query field' }, 400);
  }
  if (photoId !== undefined && (typeof photoId !== 'string' || photoId.length > 128)) {
    return c.json({ error: 'Invalid photoId field' }, 400);
  }
  if (
    timeToClickMs !== undefined &&
    (typeof timeToClickMs !== 'number' || !Number.isFinite(timeToClickMs) || timeToClickMs < 0)
  ) {
    return c.json({ error: 'Invalid timeToClickMs field' }, 400);
  }

  const trace = createTrace('TRACK');
  const logger = new Logger(trace, c.env.TELEMETRY);

  logger.trackEngagement({
    sessionId,
    action,
    query,
    photoId,
    timeToClickMs,
  });

  return c.json({ ok: true });
});

export default stats;
