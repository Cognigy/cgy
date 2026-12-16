import type { IHttpAdapter, IHttpRequest, IHttpResponse, IRestAPIClientConfig } from '@cognigy/rest-api-client';
import type { ApiClient } from './client.js';

/** The multipart body the REST client builds for uploads (the `form-data` package). */
interface FormDataLike {
  getHeaders(): Record<string, string>;
  getBuffer(): Buffer;
}

function isFormData(value: unknown): value is FormDataLike {
  return typeof value === 'object' && value !== null && typeof (value as FormDataLike).getHeaders === 'function' && typeof (value as FormDataLike).getBuffer === 'function';
}

/**
 * Lets @cognigy/rest-api-client send its requests through our ApiClient, so
 * every call follows our rules: X-API-Key auth, retries that never re-send a
 * POST after a 5xx, ApiError with hints, and the key never in messages.
 */
export class FetchAdapter implements IHttpAdapter {
  constructor(private readonly api: ApiClient) {}

  setConfig(_config: IRestAPIClientConfig): void {
    // Base URL, retries and timeouts come from ApiClient, not from the REST client.
  }

  get(request: IHttpRequest): Promise<IHttpResponse> {
    return this.request({ ...request, method: 'GET' });
  }

  post(request: IHttpRequest): Promise<IHttpResponse> {
    return this.request({ ...request, method: 'POST' });
  }

  put(request: IHttpRequest): Promise<IHttpResponse> {
    return this.request({ ...request, method: 'PUT' });
  }

  patch(request: IHttpRequest): Promise<IHttpResponse> {
    return this.request({ ...request, method: 'PATCH' });
  }

  head(request: IHttpRequest): Promise<IHttpResponse> {
    return this.request({ ...request, method: 'HEAD' });
  }

  async request(request: IHttpRequest): Promise<IHttpResponse> {
    const method = (request.method ?? 'GET').toUpperCase();
    const hasBody = request.data !== undefined && method !== 'GET' && method !== 'HEAD';

    let body: string | Buffer | undefined;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(request.headers ?? {})) {
      // The REST client's own auth header is never forwarded; ApiClient sets X-API-Key.
      if (k.toLowerCase() !== 'x-api-key' && k.toLowerCase() !== 'authorization') headers[k] = v;
    }
    if (hasBody && isFormData(request.data)) {
      // Multipart upload: the form's own Content-Type carries the boundary.
      for (const k of Object.keys(headers)) if (k.toLowerCase() === 'content-type') delete headers[k];
      Object.assign(headers, request.data.getHeaders());
      body = request.data.getBuffer();
    } else if (hasBody) {
      body = JSON.stringify(request.data);
    }

    const response = await this.api.send(method, request.url, { body, headers });
    return { data: response.data, status: response.status, statusText: response.statusText, headers: response.headers };
  }
}
