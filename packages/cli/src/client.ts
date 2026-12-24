export interface VaelClientOptions {
  baseUrl: string;
  authToken?: string;
  redirect?: RequestInit["redirect"];
  timeoutMs?: number;
}

export class VaelHttpClient {
  private readonly baseUrl: string;

  constructor(private readonly options: VaelClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (this.options.authToken) {
      headers.Authorization = `Bearer ${this.options.authToken}`;
    }

    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      redirect: this.options.redirect,
      signal: this.options.timeoutMs ? AbortSignal.timeout(this.options.timeoutMs) : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    const data = (await res.json()) as T & { error?: { code?: string; message?: string } };
    if (!res.ok) {
      const errMsg = data?.error?.message ?? `HTTP ${res.status}`;
      const errCode = data?.error?.code ?? "HTTP_ERROR";
      throw new Error(`[${errCode}] ${errMsg}`);
    }
    return data;
  }
}
