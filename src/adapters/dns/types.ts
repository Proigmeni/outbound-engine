/** Thin seam over node:dns and an HTTP HEAD request, so the DNS verifier is testable offline. */
export interface DnsResolver {
  /** Each TXT record with its chunks already joined. Empty array when none exist. */
  resolveTxt(hostname: string): Promise<string[]>;
  resolveMx(hostname: string): Promise<Array<{ exchange: string; priority: number }>>;
  /** Follows nothing: returns the first response's status and Location header. */
  probeRedirect(url: string): Promise<{ status: number; location?: string }>;
}
