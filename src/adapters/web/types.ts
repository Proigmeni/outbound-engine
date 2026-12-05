export interface FetchedPage {
  url: string;
  /** After redirects. */
  finalUrl: string;
  status: number;
  contentType: string;
  body: string;
  /** The body hit the size limit and was cut. */
  truncated: boolean;
}

export interface FetchOptions {
  maxBytes?: number;
}

/** Why a fetch was refused or failed. `blocked` = the target is not a public internet address. */
export class WebFetchError extends Error {
  constructor(
    message: string,
    readonly reason: 'blocked' | 'invalid_url' | 'network' | 'timeout' | 'too_many_redirects',
  ) {
    super(message);
    this.name = 'WebFetchError';
  }
}

/** GET a public web page. Implementations must refuse private and internal addresses (SSRF). */
export interface WebFetcher {
  readonly userAgent: string;
  fetch(url: string, opts?: FetchOptions): Promise<FetchedPage>;
}

/** POSTs JSON to a client's webhook. Same address rules as WebFetcher; no redirects. */
export interface WebhookPoster {
  postJson(url: string, body: string, headers: Record<string, string>): Promise<{ status: number }>;
}
