import { sanitizeCustomHttpHeaders } from "@vael/shared";
import { requestJsonWithLoopbackHttps } from "./runtime/loopback-https.js";

export interface VaelClientOptions {
  baseUrl: string;
  authToken?: string;
  extraHeaders?: Record<string, string>;
}

export class VaelHttpClient {
  private readonly baseUrl: string;
  private readonly authToken?: string;
  private readonly extraHeaders: Record<string, string>;

  constructor(options: VaelClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.authToken = options.authToken;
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
    if (this.authToken) {
      headers.Authorization = `Bearer ${this.authToken}`;
    }

    const res = await requestJsonWithLoopbackHttps(`${this.baseUrl}${path}`, {
      method,
      headers,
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
