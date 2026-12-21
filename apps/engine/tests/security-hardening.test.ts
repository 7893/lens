import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AI_MODELS, ApiBindings, ProcessorBindings, Logger, createTrace, IngestionTask } from '@lens/shared';
import { calculateEvolutionCapacity } from '../src/modules/operations/billing';
import { decodeCursor, encodeCursor } from '../src/modules/retrieval/cursor';
import { WorkflowProcessor } from '../src/modules/representation/WorkflowProcessor';
import { handleQueue } from '../src/handlers/queue';
import { app } from '../src/entrypoints/http';
import internal from '../src/routes/internal';
import search from '../src/routes/search';
import suggest from '../src/routes/suggest';
import stats from '../src/routes/stats';
import images from '../src/routes/images';

describe('Security & Reliability Hardening', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete (globalThis as unknown as Record<string, unknown>).caches;
  });

  describe('Billing fail-closed & dual-gateway accounting', () => {
    const logger = new Logger(createTrace('BILLING_TEST'));

    const makeEnv = (overrides: Partial<ProcessorBindings> = {}) =>
      ({
        CLOUDFLARE_API_TOKEN: 'valid-api-token-123456',
        CLOUDFLARE_ACCOUNT_ID: 'acct-123',
        SETTINGS: {
          get: vi.fn().mockResolvedValue(JSON.stringify({ evolution_cost_per_image_usd: 0.01 })),
        },
        ...overrides,
      }) as unknown as ProcessorBindings;

    it('fails closed on HTTP 401/403 error', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, status: 401 } as unknown as Response);
      const cap = await calculateEvolutionCapacity(makeEnv(), 1.0, logger);
      expect(cap).toBe(0);
    });

    it('fails closed on GraphQL errors', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ errors: [{ message: 'Invalid filter' }] }),
      } as unknown as Response);
      const cap = await calculateEvolutionCapacity(makeEnv(), 1.0, logger);
      expect(cap).toBe(0);
    });

    it('fails closed when estimatedCostPerImage <= 0', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ data: { viewer: { accounts: [{ aiGatewayRequestsAdaptiveGroups: [] }] } } }),
      } as unknown as Response);
      const env = makeEnv({
        SETTINGS: {
          get: vi.fn().mockResolvedValue(JSON.stringify({ evolution_cost_per_image_usd: 0 })),
        } as unknown as KVNamespace,
      });
      const cap = await calculateEvolutionCapacity(env, 1.0, logger);
      expect(cap).toBe(0);
    });

    it('aggregates costs across both lens-gateway and lens-gateway-prepaid', async () => {
      const seenGateways: string[] = [];
      globalThis.fetch = vi.fn().mockImplementation(async (_url, init?: RequestInit) => {
        const parsed = JSON.parse(String(init?.body || '{}'));
        seenGateways.push(parsed.variables.gateway);
        const cost = parsed.variables.gateway === 'lens-gateway' ? 0.3 : 0.2;
        return {
          ok: true,
          json: async () => ({
            data: {
              viewer: {
                accounts: [
                  {
                    aiGatewayRequestsAdaptiveGroups: [
                      {
                        sum: { cost, uncachedTokensIn: 100, uncachedTokensOut: 50 },
                        dimensions: { model: AI_MODELS.TEXT },
                      },
                    ],
                  },
                ],
              },
            },
          }),
        } as unknown as Response;
      });

      const cap = await calculateEvolutionCapacity(makeEnv(), 1.0, logger);
      expect(seenGateways).toEqual(['lens-gateway', 'lens-gateway-prepaid']);
      // remaining = 1.0 - (0.3 + 0.2) = 0.5; floor((0.5 * 0.95) / 0.01) = 47
      expect(cap).toBe(47);
    });
  });

  describe('Cursor validation', () => {
    it('rejects negative, NaN, and non-integer offsets', () => {
      expect(decodeCursor(encodeCursor({ offset: 10, queryHash: 'abc', version: 'v1' }))).toEqual({
        offset: 10,
        queryHash: 'abc',
        version: 'v1',
      });
      expect(decodeCursor(encodeCursor({ offset: -5, queryHash: 'abc', version: 'v1' }))).toBeNull();
      expect(decodeCursor(encodeCursor({ offset: 1.5, queryHash: 'abc', version: 'v1' }))).toBeNull();
      expect(decodeCursor(encodeCursor({ offset: Number.NaN, queryHash: 'abc', version: 'v1' }))).toBeNull();
    });
  });

  describe('WorkflowProcessor download hardening', () => {
    const logger = new Logger(createTrace('WF_TEST'));

    it('throws if displayUrl fetch fails and uses Authorization header for api.unsplash.com', async () => {
      const mockR2 = { put: vi.fn().mockResolvedValue(undefined) } as unknown as R2Bucket;
      const env = {
        R2: mockR2,
        UNSPLASH_API_KEY: 'secret-key',
      } as unknown as ProcessorBindings;

      const processor = new WorkflowProcessor(env, logger);

      // Fail displayUrl fetch
      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { status: 200 }))
        .mockResolvedValueOnce(new Response('Upstream Error', { status: 502 }));

      await expect(
        processor.downloadAndStore('p1', 'https://images.unsplash.com/raw', 'https://images.unsplash.com/reg'),
      ).rejects.toThrow(/Failed to fetch display asset/);

      // Reject untrusted download_location origin and accept api.unsplash.com with Authorization header
      const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
      globalThis.fetch = vi.fn().mockImplementation(async (url: string | URL | Request, init?: RequestInit) => {
        fetchCalls.push({ url: String(url), init });
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      });

      await processor.downloadAndStore('p2', 'https://images.unsplash.com/raw', 'https://images.unsplash.com/reg', {
        id: 'p2',
        created_at: '2026-09-01T00:00:00Z',
        width: 100,
        height: 100,
        color: '#000',
        description: null,
        alt_description: null,
        urls: { raw: '', full: '', regular: '', small: '', thumb: '' },
        links: {
          self: '',
          html: '',
          download: '',
          download_location: 'https://api.unsplash.com/photos/p2/download?ixid=abc123',
        },
        user: { id: 'u1', username: 'u', name: 'U' },
      });

      const dlCall = fetchCalls[2];
      expect(dlCall.url).toBe('https://api.unsplash.com/photos/p2/download?ixid=abc123');
      expect(dlCall.url).not.toContain('client_id=');
      expect((dlCall.init?.headers as Record<string, string>)?.Authorization).toBe('Client-ID secret-key');

      // Untrusted origin should NOT be fetched
      fetchCalls.length = 0;
      await processor.downloadAndStore('p3', 'https://images.unsplash.com/raw', 'https://images.unsplash.com/reg', {
        id: 'p3',
        created_at: '2026-09-01T00:00:00Z',
        width: 100,
        height: 100,
        color: '#000',
        description: null,
        alt_description: null,
        urls: { raw: '', full: '', regular: '', small: '', thumb: '' },
        links: {
          self: '',
          html: '',
          download: '',
          download_location: 'https://evil.example.com/steal',
        },
        user: { id: 'u1', username: 'u', name: 'U' },
      });
      expect(fetchCalls).toHaveLength(2);
    });

    it('stores raw originals in RAW_R2 under Unsplash/{YYYYMM}/ and thumbnails in R2 under display/{YYYYMM}/', async () => {
      const mockR2 = { put: vi.fn().mockResolvedValue(undefined) } as unknown as R2Bucket;
      const mockRawR2 = { put: vi.fn().mockResolvedValue(undefined) } as unknown as R2Bucket;
      const env = {
        R2: mockR2,
        RAW_R2: mockRawR2,
        UNSPLASH_API_KEY: 'secret-key',
      } as unknown as ProcessorBindings;

      globalThis.fetch = vi
        .fn()
        .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), { status: 200 }))
        .mockResolvedValueOnce(new Response(new Uint8Array([4, 5, 6]), { status: 200 }));

      const processor = new WorkflowProcessor(env, logger);
      const keys = await processor.downloadAndStore(
        'p-split',
        'https://images.unsplash.com/raw',
        'https://images.unsplash.com/reg',
        {
          id: 'p-split',
          created_at: '2026-12-21T00:00:00Z',
          width: 100,
          height: 100,
          color: '#000',
          description: null,
          alt_description: null,
          urls: { raw: '', full: '', regular: '', small: '', thumb: '' },
          links: { self: '', html: '', download: '', download_location: '' },
          user: { id: 'u1', username: 'u', name: 'U' },
        },
      );

      expect(keys).toEqual({
        rawKey: 'Unsplash/202612/p-split.jpg',
        displayKey: 'display/202612/p-split.jpg',
      });
      expect(mockRawR2.put).toHaveBeenCalledWith('Unsplash/202612/p-split.jpg', expect.anything(), expect.anything());
      expect(mockR2.put).toHaveBeenCalledWith('display/202612/p-split.jpg', expect.anything(), expect.anything());
    });
  });

  describe('Queue deterministic workflow ID', () => {
    it('creates workflow with deterministic wf-<photoId> ID', async () => {
      const createMock = vi.fn().mockResolvedValue(undefined);
      const ackMock = vi.fn();
      const batch = {
        messages: [
          {
            body: {
              type: 'process-photo',
              photoId: 'photo-det-1',
              downloadUrl: 'https://images.unsplash.com/raw',
            } as IngestionTask,
            ack: ackMock,
            retry: vi.fn(),
          },
        ],
      } as unknown as MessageBatch<IngestionTask>;

      const env = {
        PHOTO_WORKFLOW: { create: createMock },
      } as unknown as ProcessorBindings;

      await handleQueue(batch, env);

      expect(createMock).toHaveBeenCalledWith({
        id: 'wf-photo-det-1',
        params: expect.objectContaining({ photoId: 'photo-det-1' }),
      });
      expect(ackMock).toHaveBeenCalledTimes(1);
    });

    it('acknowledges duplicate workflow deliveries without retrying or emitting queue_error', async () => {
      const createMock = vi.fn().mockRejectedValue(new Error('(instance.already_exists) Instance already exists'));
      const ackMock = vi.fn();
      const retryMock = vi.fn();
      const writeDataPointMock = vi.fn();
      const batch = {
        messages: [
          {
            body: {
              type: 'process-photo',
              photoId: 'photo-dup-1',
              downloadUrl: 'https://images.unsplash.com/raw',
            } as IngestionTask,
            ack: ackMock,
            retry: retryMock,
          },
        ],
      } as unknown as MessageBatch<IngestionTask>;

      const env = {
        PHOTO_WORKFLOW: { create: createMock },
        TELEMETRY: { writeDataPoint: writeDataPointMock },
      } as unknown as ProcessorBindings;

      await handleQueue(batch, env);

      expect(ackMock).toHaveBeenCalledTimes(1);
      expect(retryMock).not.toHaveBeenCalled();
      expect(writeDataPointMock).not.toHaveBeenCalled();
    });
  });

  describe('HTTP security headers, CORS, and route validation', () => {
    it('sets security headers and restricts localhost CORS in production and on admin/internal paths', async () => {
      const prodEnv = { ENVIRONMENT: 'production' } as unknown as ApiBindings;

      const healthRes = await app.request('/health', { headers: { Origin: 'http://localhost:5173' } }, prodEnv);
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get('strict-transport-security')).toContain('max-age=');
      expect(healthRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(healthRes.headers.get('x-frame-options')).toBe('DENY');
      expect(healthRes.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
      expect(healthRes.headers.get('access-control-allow-origin')).toBeNull();

      const prodOriginRes = await app.request(
        '/health',
        { headers: { Origin: 'https://lens.53.workers.dev' } },
        prodEnv,
      );
      expect(prodOriginRes.headers.get('access-control-allow-origin')).toBe('https://lens.53.workers.dev');

      const adminCorsRes = await app.request(
        '/internal/health',
        { headers: { Origin: 'https://lens.53.workers.dev' } },
        prodEnv,
      );
      expect(adminCorsRes.headers.get('access-control-allow-origin')).toBeNull();
    });

    it('sets X-Content-Type-Options: nosniff on R2 image responses', async () => {
      globalThis.caches = {
        default: { match: vi.fn().mockResolvedValue(null), put: vi.fn().mockResolvedValue(undefined) },
      } as unknown as CacheStorage;
      const mockEnv = {
        R2: {
          get: vi.fn().mockResolvedValue({
            body: new ReadableStream(),
            httpEtag: '"etag-1"',
            writeHttpMetadata: vi.fn(),
          }),
        },
        SETTINGS: { get: vi.fn(), put: vi.fn() },
        DB: { prepare: vi.fn() },
      } as unknown as ApiBindings;

      const res = await images.request('/display/202609/sample.jpg', {}, mockEnv, {
        waitUntil: vi.fn(),
      } as unknown as ExecutionContext);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    });

    it('caps search query length and skips recordSuggestion on empty results', async () => {
      globalThis.caches = {
        default: { match: vi.fn().mockResolvedValue(null), put: vi.fn().mockResolvedValue(undefined) },
      } as unknown as CacheStorage;
      const mockSettings = { get: vi.fn().mockResolvedValue(null), put: vi.fn().mockResolvedValue(undefined) };
      const mockEnv = {
        AI: { run: vi.fn().mockResolvedValue({ data: [[0.1, 0.2]] }) },
        VECTORIZE: { query: vi.fn().mockResolvedValue({ matches: [] }) },
        DB: {
          prepare: vi.fn().mockReturnValue({ bind: () => ({ all: async () => ({ results: [] }) }) }),
        },
        SETTINGS: mockSettings,
        RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
      } as unknown as ApiBindings;

      const waitUntil = vi.fn();
      const longRes = await search.request(`/?q=${'a'.repeat(201)}`, {}, mockEnv, {
        waitUntil,
      } as unknown as ExecutionContext);
      expect(longRes.status).toBe(400);

      const emptyRes = await search.request('/?q=nothingfound', {}, mockEnv, {
        waitUntil,
      } as unknown as ExecutionContext);
      expect(emptyRes.status).toBe(200);
      expect(waitUntil).not.toHaveBeenCalled();
    });

    it('handles corrupted KV JSON in suggest and validates stats track payload types', async () => {
      const mockEnv = {
        SETTINGS: { get: vi.fn().mockResolvedValue('{corrupted-json') },
        TELEMETRY: { writeDataPoint: vi.fn() },
      } as unknown as ApiBindings;

      const suggestRes = await suggest.request('/?q=sunset', {}, mockEnv);
      expect(suggestRes.status).toBe(200);
      expect(await suggestRes.json()).toEqual({ suggestions: [] });

      const badTrackRes = await stats.request(
        new Request('http://localhost/track', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId: 's1', action: 'click', query: 12345 }),
        }),
        {},
        mockEnv,
      );
      expect(badTrackRes.status).toBe(400);
    });

    it('reports degraded internal health when R2 fails and accepts falsy config values', async () => {
      const secret = 'test-only-administrative-secret-32-characters';
      const mockEnv = {
        ENVIRONMENT: 'production',
        INTERNAL_API_SECRET: secret,
        ADMIN_RATE_LIMITER: { limit: async () => ({ success: true }) },
        DB: {
          prepare: vi.fn().mockReturnValue({
            bind: vi.fn().mockReturnValue({
              first: vi.fn().mockResolvedValue({ index_generation: 'gen-1' }),
              run: vi.fn().mockResolvedValue({ success: true }),
            }),
            first: vi.fn().mockResolvedValue({ index_generation: 'gen-1' }),
          }),
          batch: vi.fn().mockResolvedValue([]),
        },
        R2: {
          head: vi.fn().mockRejectedValue(new Error('R2 down')),
        },
        SETTINGS: {
          get: vi.fn().mockResolvedValue(null),
        },
      } as unknown as ApiBindings;

      const healthRes = await internal.request('/health', { headers: { authorization: `Bearer ${secret}` } }, mockEnv);
      expect(healthRes.status).toBe(200);
      const healthData = await healthRes.json();
      expect(healthData.status).toBe('degraded');
      expect(healthData.dependencies.r2).toBe('unhealthy');

      // Invalid JSON returns 400
      const badJsonRes = await internal.request(
        '/config',
        {
          method: 'POST',
          headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
          body: '{broken',
        },
        mockEnv,
      );
      expect(badJsonRes.status).toBe(400);

      // Falsy values (false, 0, "") should be accepted
      for (const value of [false, 0, '']) {
        const res = await internal.request(
          '/config',
          {
            method: 'POST',
            headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
            body: JSON.stringify({ key: 'flag', version: 'v1', value, reason: 'test falsy' }),
          },
          mockEnv,
        );
        expect(res.status).toBe(200);
      }
    });
  });
});
