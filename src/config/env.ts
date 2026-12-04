import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.string().default('info'),
  API_PORT: z.coerce.number().int().default(3000),
  OPERATOR_API_KEY: z.string().min(16),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  CREDENTIAL_KEY_ACTIVE_VERSION: z.coerce.number().int().positive().default(1),
  WORKER_GROUP: z
    .enum(['scheduler', 'pipeline', 'sender', 'inbound', 'infra', 'all'])
    .default('all'),
  LLM_PROVIDER: z.enum(['mock', 'openai-compatible']).default('mock'),
  LLM_BASE_URL: z.url().default('https://api.openai.com/v1'),
  LLM_API_KEY: z.string().optional(),
  LLM_MODEL: z.string().optional(),
  LLM_JSON_MODE: z.enum(['json_object', 'none']).default('json_object'),
  VERIFIER_PROVIDER: z.enum(['mock', 'millionverifier']).default('mock'),
  VERIFIER_API_KEY: z.string().optional(),
  NOTIFIER: z.enum(['log', 'mock']).default('log'),
  /** Sent on research fetches and matched against robots.txt groups. */
  RESEARCH_USER_AGENT: z.string().min(3).default('OutboundResearchBot/1.0'),
});

export type Env = z.infer<typeof schema>;

let cached: Env | undefined;

/** Parsed lazily so unit tests can import modules without a full environment. */
export function env(): Env {
  cached ??= schema.parse(process.env);
  return cached;
}

/** Collects CREDENTIAL_KEY_V{n} variables into a version → key map. */
export function credentialKeysFromEnv(source: NodeJS.ProcessEnv = process.env): Map<number, Buffer> {
  const keys = new Map<number, Buffer>();
  for (const [name, value] of Object.entries(source)) {
    const match = /^CREDENTIAL_KEY_V(\d+)$/.exec(name);
    if (!match || !value) continue;
    const key = Buffer.from(value, 'base64');
    if (key.length !== 32) throw new Error(`${name} must be 32 bytes, base64-encoded`);
    keys.set(Number(match[1]), key);
  }
  return keys;
}
