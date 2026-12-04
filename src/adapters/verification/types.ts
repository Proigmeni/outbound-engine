export type VerificationVerdict = 'VALID' | 'INVALID' | 'CATCH_ALL' | 'RISKY' | 'UNKNOWN';

export interface VerificationResult {
  email: string;
  verdict: VerificationVerdict;
  /** Provider response; stored on Lead.verificationPayload. */
  raw?: unknown;
}

/** Bulk email verification (MillionVerifier, ZeroBounce, ...). Runs after local syntax + MX checks. */
export interface EmailVerifier {
  readonly provider: string;
  /** Largest batch a single call accepts. */
  readonly maxBatchSize: number;
  verify(emails: string[]): Promise<VerificationResult[]>;
}
