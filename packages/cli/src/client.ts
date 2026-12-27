import { sanitizeCustomHttpHeaders } from "@vael/shared";
import { requestJsonWithLoopbackHttps } from "./runtime/loopback-https.js";

export interface VaelClientOptions {
  baseUrl: string;
  authToken?: string;
  redirect?: RequestInit["redirect"];
  timeoutMs?: number;
  extraHeaders?: Record<string, string>;
}

export class VaelHttpClient {
  private readonly baseUrl: string;
  private readonly extraHeaders: Record<string, string>;

  constructor(private readonly options: VaelClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.extraHeaders = sanitizeCustomHttpHeaders(options.extraHeaders);
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {
      ...this.extraHeaders,
      Accept: "application/json",
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (this.options.authToken) {
      headers.Authorization = `Bearer ${this.options.authToken}`;
    }

    const res = await requestJsonWithLoopbackHttps(`${this.baseUrl}${path}`, {
      method,
      headers,
      redirect: this.options.redirect,
      timeoutMs: this.options.timeoutMs,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    const data = res.json() as T & { error?: { code?: string; message?: string } };
    if (!res.ok) {
      const errMsg = data?.error?.message ?? `HTTP ${res.status}`;
      const errCode = data?.error?.code ?? "HTTP_ERROR";
      throw new Error(`[${errCode}] ${errMsg}`);
    }
    return data;
  }
}
