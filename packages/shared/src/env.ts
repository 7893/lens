import { IngestionTask } from './types';

// Base bindings shared across all workers
export interface BaseBindings {
  DB: D1Database;
  HYPERDRIVE?: Hyperdrive;
  R2: R2Bucket;
  RAW_R2?: R2Bucket;
  VECTORIZE: VectorizeIndex;
  AI: Ai;
  SETTINGS: KVNamespace;
  TELEMETRY: AnalyticsEngineDataset;
}

export interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

// Unified bindings (merged api + processor)
export interface ApiBindings extends BaseBindings {
  ENVIRONMENT?: string;
  INTERNAL_API_SECRET?: string;
  ADMIN_RATE_LIMITER?: RateLimit;
  RATE_LIMITER: RateLimit;
  PHOTO_QUEUE: Queue<IngestionTask>;
  PHOTO_WORKFLOW: Workflow;
  UNSPLASH_API_KEY: string;
  CLOUDFLARE_API_TOKEN: string;
  CLOUDFLARE_ACCOUNT_ID: string;
  ASSETS: Fetcher;
}

// Alias for processor code
export type ProcessorBindings = ApiBindings;
