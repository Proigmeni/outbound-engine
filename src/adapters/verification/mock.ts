import type { EmailVerifier, VerificationResult, VerificationVerdict } from './types.js';

/** Every address is VALID unless scripted otherwise. */
export class MockVerifier implements EmailVerifier {
  readonly provider = 'mock';
  readonly maxBatchSize = 50;
  readonly verdicts = new Map<string, VerificationVerdict>();
  readonly calls: string[][] = [];
  failNext: Error | null = null;
  /** Addresses left unanswered (as if their individual call failed). */
  readonly unanswered = new Set<string>();

  async verify(emails: string[]): Promise<VerificationResult[]> {
    this.calls.push(emails);
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = null;
      throw err;
    }
    return emails
      .filter((email) => !this.unanswered.has(email))
      .map((email) => ({ email, verdict: this.verdicts.get(email) ?? 'VALID', raw: { mock: true } }));
  }
}
