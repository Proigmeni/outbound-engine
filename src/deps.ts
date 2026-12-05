import { IcemailAdapter, ManualInfraAdapter, type InfraProviderAdapter } from './adapters/infra-provider/index.js';
import { ImapFlowReader, type MailboxReader } from './adapters/imap/index.js';
import { MockLlmClient, OpenAiCompatibleClient, type LlmClient } from './adapters/llm/index.js';
import { MillionVerifier, MockVerifier, type EmailVerifier } from './adapters/verification/index.js';
import { SafeWebFetcher, type WebFetcher, type WebhookPoster } from './adapters/web/index.js';
import { bullJobQueue, type JobQueue } from './queues/index.js';
import { NodeDnsResolver, type DnsResolver } from './adapters/dns/index.js';
import { createNotifier, type OperatorNotifier } from './adapters/notifier/index.js';
import { NodemailerTransport, type MailTransport } from './adapters/smtp/index.js';
import { credentialKeysFromEnv, env } from './config/env.js';
import { SecretBox } from './lib/crypto.js';

/**
 * Every external dependency, built once per process. Modules take the narrow
 * slice they need (e.g. `Pick<Deps, 'resolver'>`); tests pass mocks.
 */
export interface Deps {
  box: SecretBox;
  transport: MailTransport;
  reader: MailboxReader;
  resolver: DnsResolver;
  notifier: OperatorNotifier;
  /** Keyed by Domain.infraProvider. */
  infraProviders: ReadonlyMap<string, InfraProviderAdapter>;
  verifier: EmailVerifier;
  llm: LlmClient;
  web: WebFetcher;
  webhooks: WebhookPoster;
  jobs: JobQueue;
  now: () => Date;
}

export function depsFromEnv(): Deps {
  return {
    box: new SecretBox(credentialKeysFromEnv(), env().CREDENTIAL_KEY_ACTIVE_VERSION),
    transport: new NodemailerTransport(),
    reader: new ImapFlowReader(),
    resolver: new NodeDnsResolver(),
    notifier: createNotifier(env().NOTIFIER),
    infraProviders: new Map<string, InfraProviderAdapter>([
      ['manual', new ManualInfraAdapter()],
      ['icemail', new IcemailAdapter()],
    ]),
    verifier: verifierFromEnv(),
    llm: llmFromEnv(),
    ...(() => {
      const fetcher = new SafeWebFetcher({ userAgent: env().RESEARCH_USER_AGENT });
      return { web: fetcher, webhooks: fetcher };
    })(),
    jobs: bullJobQueue,
    now: () => new Date(),
  };
}

/** Mocks answer VALID / "qualified" for everything: never acceptable in production. */
function refuseMockInProduction(what: string, variable: string): void {
  if (env().NODE_ENV === 'production') throw new Error(`${variable}=mock is not allowed in production; configure a real ${what}`);
}

function verifierFromEnv(): EmailVerifier {
  const e = env();
  if (e.VERIFIER_PROVIDER === 'mock') {
    refuseMockInProduction('email verifier', 'VERIFIER_PROVIDER');
    return new MockVerifier();
  }
  if (!e.VERIFIER_API_KEY) throw new Error('VERIFIER_API_KEY is required when VERIFIER_PROVIDER=millionverifier');
  return new MillionVerifier({ apiKey: e.VERIFIER_API_KEY });
}

function llmFromEnv(): LlmClient {
  const e = env();
  if (e.LLM_PROVIDER === 'mock') {
    refuseMockInProduction('LLM', 'LLM_PROVIDER');
    return new MockLlmClient()
      .on('icp-score', () => ({ score: 1, reason: 'mock LLM: every lead qualifies' }))
      .on('draft-sequence', (req) => {
        const steps = (JSON.parse(req.messages[1]!.content.split('\n').slice(1).join('\n')) as { steps: Array<{ step: number }> }).steps;
        return {
          subject: 'Quick question',
          steps: steps.map((s) => ({ stepNumber: s.step, body: `Hi there,\n\nMock draft for step ${s.step}.\n\nAlex` })),
        };
      })
      .on('draft-step', () => ({ subject: 'Quick question', body: 'Hi there,\n\nMock regenerated draft.\n\nAlex' }))
      .on('classify-reply', () => ({ classification: 'OTHER', confidence: 1, reason: 'mock LLM: every reply needs a human' }));
  }
  if (!e.LLM_API_KEY || !e.LLM_MODEL) throw new Error('LLM_API_KEY and LLM_MODEL are required when LLM_PROVIDER=openai-compatible');
  return new OpenAiCompatibleClient({ baseUrl: e.LLM_BASE_URL, apiKey: e.LLM_API_KEY, model: e.LLM_MODEL, jsonMode: e.LLM_JSON_MODE });
}
