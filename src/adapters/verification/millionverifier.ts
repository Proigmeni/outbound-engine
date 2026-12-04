import type { EmailVerifier, VerificationResult, VerificationVerdict } from './types.js';

export interface MillionVerifierOptions {
  apiKey: string;
  baseUrl?: string;
  /** Per-email server-side timeout, 2–60 s. */
  timeoutSeconds?: number;
  concurrency?: number;
}

/** A verifier failure that will not fix itself (bad key, no credits). */
export class VerifierConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VerifierConfigError';
  }
}

/**
 * MillionVerifier's real-time API (GET /api/v3?api=&email=&timeout=), one call
 * per address with bounded concurrency; at our volumes this is simpler than the
 * file-based bulk API. Their documented limit is 160 requests/second per account.
 *
 * Observed against their demo keys (December 2026): `result` is one of ok,
 * catch_all, invalid, unknown, disposable, unverified; errors come back as HTTP 200
 * with a non-empty `error` ("Apikey not found", "Insufficient credits", "Internal
 * error"). Unrecognised results map to UNKNOWN (dropped).
 *
 * Addresses whose call failed are left out of the result (credits for the others
 * are not wasted); if none was answered, the first error is thrown. A
 * configuration error (bad key, no credits) stops the batch at once.
 */
export class MillionVerifier implements EmailVerifier {
  readonly provider = 'millionverifier';
  readonly maxBatchSize = 50;

  constructor(private readonly opts: MillionVerifierOptions) {}

  async verify(emails: string[]): Promise<VerificationResult[]> {
    const results: Array<VerificationResult | undefined> = new Array(emails.length);
    const errors: unknown[] = [];
    let configError: VerifierConfigError | undefined;
    let next = 0;
    const worker = async () => {
      while (next < emails.length && !configError) {
        const i = next++;
        try {
          results[i] = await this.verifyOne(emails[i]!);
        } catch (err) {
          if (err instanceof VerifierConfigError) configError = err;
          else errors.push(err);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.opts.concurrency ?? 5, emails.length) }, worker));
    if (configError) throw configError;
    const answered = results.filter((r): r is VerificationResult => r !== undefined);
    if (answered.length === 0 && errors.length > 0) throw errors[0];
    return answered;
  }

  private async verifyOne(email: string): Promise<VerificationResult> {
    const url = new URL('/api/v3/', this.opts.baseUrl ?? 'https://api.millionverifier.com');
    url.searchParams.set('api', this.opts.apiKey);
    url.searchParams.set('email', email);
    url.searchParams.set('timeout', String(this.opts.timeoutSeconds ?? 20));

    const res = await fetch(url, { signal: AbortSignal.timeout(((this.opts.timeoutSeconds ?? 20) + 15) * 1000) });
    if (!res.ok) throw new Error(`MillionVerifier HTTP ${res.status}`);
    const body = (await res.json()) as { result?: string; error?: string; [k: string]: unknown };
    if (body.error) {
      if (/api.?key|credit|blocked/i.test(body.error)) throw new VerifierConfigError(`MillionVerifier: ${body.error}`);
      throw new Error(`MillionVerifier: ${body.error}`);
    }
    return { email, verdict: mapResult(body.result), raw: body };
  }
}

export function mapResult(result: string | undefined): VerificationVerdict {
  switch (result?.toLowerCase()) {
    case 'ok':
      return 'VALID';
    case 'catch_all':
      return 'CATCH_ALL';
    case 'invalid':
    case 'disposable':
      return 'INVALID';
    default:
      return 'UNKNOWN';
  }
}
