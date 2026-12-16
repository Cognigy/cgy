// Named import: the package is CommonJS; Node and its types both expose RestAPIClient by name.
import { RestAPIClient, type TRestAPIClient } from '@cognigy/rest-api-client';
import { CgyError, ExitCode } from '../errors.js';
import { FetchAdapter } from './adapter.js';

/** The three Cognigy REST APIs, all on the same host (ADR 0001). */
export type ApiBase = 'core' | 'agents' | 'testing';

const BASE_PATHS: Record<ApiBase, string> = {
  core: '/new/v2.0',
  agents: '/v1',
  testing: '/testing',
};

export interface ApiClientOptions {
  baseUrl: string;
  apiKey: string;
  /** Environment name, used in error hints. */
  environment?: string;
  fetch?: typeof fetch;
  /** Attempts per request including the first (default 4). */
  maxAttempts?: number;
  /** First backoff delay in ms (default 500); doubles each retry. */
  backoffMs?: number;
  /** Upper bound for a single wait, including Retry-After (default 30 s). */
  maxDelayMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  debug?: (message: string) => void;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
}

export interface SendOptions {
  /** Already serialised body, or multipart form data (fetch sets the boundary). */
  body?: string | Buffer | FormData;
  headers?: Record<string, string>;
  /** Return the body as a Buffer instead of parsing JSON. */
  binary?: boolean;
}

export interface SendResult {
  data: unknown;
  status: number;
  statusText: string;
  headers: Record<string, string>;
}

/** A failed API call. The message never contains the API key or query values. */
export class ApiError extends CgyError {
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly traceId?: string;

  constructor(status: number, method: string, path: string, detail: string, extra: { traceId?: string; hint?: string; code?: string } = {}) {
    super(`${method} ${path} failed${status ? ` with ${status}` : ''}: ${detail}`, ExitCode.Error, {
      code: extra.code ?? (status === 0 ? 'api.network' : `api.${status}`),
      hint: extra.hint,
      details: { status, method, path, ...(extra.traceId ? { traceId: extra.traceId } : {}) },
    });
    this.status = status;
    this.method = method;
    this.path = path;
    this.traceId = extra.traceId;
  }
}

const RETRY_STATUS = new Set([429, 502, 503, 504]);
const IDEMPOTENT = new Set(['GET', 'HEAD', 'PUT', 'DELETE', 'PATCH']);

/**
 * The only place that makes HTTP calls (SPEC.md §10). Retries rate limits and
 * gateway errors with exponential backoff, honouring Retry-After. Non-idempotent
 * requests (POST) are retried only on 429, which means the server did not
 * process them.
 */
export class ApiClient {
  readonly origin: string;
  private readonly apiKey: string;
  private restClient?: TRestAPIClient;
  private readonly opts: Required<Omit<ApiClientOptions, 'baseUrl' | 'apiKey' | 'environment' | 'debug'>> & Pick<ApiClientOptions, 'environment' | 'debug'>;

  constructor(options: ApiClientOptions) {
    let url: URL;
    try {
      url = new URL(options.baseUrl);
    } catch {
      throw new CgyError(`Invalid baseUrl: ${options.baseUrl}`, ExitCode.Error, { code: 'config.invalid' });
    }
    this.origin = url.origin;
    this.apiKey = options.apiKey;
    this.opts = {
      fetch: options.fetch ?? globalThis.fetch,
      maxAttempts: options.maxAttempts ?? 4,
      backoffMs: options.backoffMs ?? 500,
      maxDelayMs: options.maxDelayMs ?? 30_000,
      timeoutMs: options.timeoutMs ?? 60_000,
      sleep: options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      environment: options.environment,
      debug: options.debug,
    };
  }

  get<T>(base: ApiBase, path: string, query?: RequestOptions['query']): Promise<T> {
    return this.request<T>('GET', base, path, { query });
  }

  post<T>(base: ApiBase, path: string, body?: unknown): Promise<T> {
    return this.request<T>('POST', base, path, { body });
  }

  patch<T>(base: ApiBase, path: string, body?: unknown): Promise<T> {
    return this.request<T>('PATCH', base, path, { body });
  }

  delete<T>(base: ApiBase, path: string, query?: RequestOptions['query']): Promise<T> {
    return this.request<T>('DELETE', base, path, { query });
  }

  async request<T>(method: string, base: ApiBase, path: string, options: RequestOptions = {}): Promise<T> {
    const url = new URL(`${this.origin}${BASE_PATHS[base]}${path}`);
    for (const [k, v] of Object.entries(options.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
    const body = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const response = await this.send(method, `${url.pathname}${url.search}`, {
      body,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    });
    return response.data as T;
  }

  /**
   * The typed Cognigy REST client (@cognigy/rest-api-client), sending every
   * request through this ApiClient. Use it for all resource operations.
   */
  get cognigy(): TRestAPIClient {
    if (this.restClient) return this.restClient;
    const client = new RestAPIClient({ baseUrl: this.origin, httpAdapter: new FetchAdapter(this) });
    // Only resumable (tus) uploads bypass the adapter; they read the key from here.
    client.setCredentials({ type: 'ApiKey', apiKey: this.apiKey });
    this.restClient = client;
    return client;
  }

  /**
   * Downloads binary content (e.g. a package zip) from this origin, with the
   * API key. Retried like a GET.
   */
  async download(pathOrUrl: string): Promise<Buffer> {
    const response = await this.send('GET', pathOrUrl, { headers: { Accept: '*/*' }, binary: true });
    return response.data as Buffer;
  }

  /**
   * Sends one request with retries and returns the parsed response.
   * `pathAndQuery` is relative to the origin (e.g. "/v2.0/projects?limit=1");
   * an absolute URL is accepted only for this origin.
   */
  async send(method: string, pathAndQuery: string, options: SendOptions = {}): Promise<SendResult> {
    method = method.toUpperCase();
    const url = new URL(pathAndQuery, this.origin);
    if (url.origin !== this.origin) {
      throw new CgyError(`Refusing to send the API key to another host: ${url.origin}`, ExitCode.Error, { code: 'api.foreign_host' });
    }
    // Shown in messages: the path only, never the query (it may contain filters or tokens).
    const shownPath = url.pathname;

    for (let attempt = 1; ; attempt++) {
      let response: Response;
      try {
        response = await this.opts.fetch(url, {
          method,
          headers: { Accept: 'application/json', ...options.headers, 'X-API-Key': this.apiKey },
          body: options.body,
          signal: AbortSignal.timeout(this.opts.timeoutMs),
        });
      } catch (error) {
        const reason = (error as Error).name === 'TimeoutError' ? `timed out after ${this.opts.timeoutMs} ms` : (error as Error).message;
        if (IDEMPOTENT.has(method) && attempt < this.opts.maxAttempts) {
          await this.wait(attempt, null, `${method} ${shownPath}: ${reason}`);
          continue;
        }
        throw new ApiError(0, method, shownPath, reason, { hint: `Check that ${this.origin} is reachable.` });
      }

      this.opts.debug?.(`${method} ${shownPath} -> ${response.status}`);
      const retryable = response.status === 429 || (RETRY_STATUS.has(response.status) && IDEMPOTENT.has(method));
      if (retryable && attempt < this.opts.maxAttempts) {
        await this.wait(attempt, response.headers.get('retry-after'), `${method} ${shownPath}: ${response.status}`);
        continue;
      }

      if (options.binary && response.ok) {
        return {
          data: Buffer.from(await response.arrayBuffer()),
          status: response.status,
          statusText: response.statusText,
          headers: Object.fromEntries(response.headers.entries()),
        };
      }
      const text = await response.text();
      let json: unknown = undefined;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
      }
      if (response.ok) {
        return {
          data: json === undefined && text ? text : json,
          status: response.status,
          statusText: response.statusText,
          headers: Object.fromEntries(response.headers.entries()),
        };
      }
      throw this.toError(response.status, method, shownPath, json, text);
    }
  }

  private async wait(attempt: number, retryAfter: string | null, why: string): Promise<void> {
    let ms = this.opts.backoffMs * 2 ** (attempt - 1);
    if (retryAfter) {
      const seconds = Number(retryAfter);
      const date = Date.parse(retryAfter);
      if (Number.isFinite(seconds)) ms = seconds * 1000;
      else if (Number.isFinite(date)) ms = Math.max(0, date - Date.now());
    }
    ms = Math.min(ms, this.opts.maxDelayMs);
    this.opts.debug?.(`${why}; retrying in ${ms} ms (attempt ${attempt + 1} of ${this.opts.maxAttempts})`);
    await this.opts.sleep(ms);
  }

  private toError(status: number, method: string, path: string, json: unknown, text: string): ApiError {
    const body = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
    const detail = String(body.detail ?? body.message ?? body.error ?? body.title ?? (text.slice(0, 200) || 'no details'));
    const traceId = typeof body.traceId === 'string' ? body.traceId : undefined;
    const env = this.opts.environment ? ` for environment '${this.opts.environment}'` : '';
    const hint =
      status === 401
        ? `The API key${env} was rejected. Check the variable it is read from.`
        : status === 403
          ? `The API key${env} is not allowed to do this. Check the user's role in the project.`
          : status === 429
            ? 'Rate limited by Cognigy; retries were exhausted. Try again later.'
            : undefined;
    return new ApiError(status, method, path, detail, { traceId, hint });
  }
}

/** A Cognigy object id: 24 hex characters. */
export function isObjectId(value: string): boolean {
  return /^[0-9a-f]{24}$/.test(value);
}
