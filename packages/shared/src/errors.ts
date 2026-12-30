export type VaelErrorCode =
  | "VALIDATION_ERROR"
  | "NOT_FOUND"
  | "CONFLICT"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NODE_OFFLINE"
  | "CAPABILITY_UNSUPPORTED"
  | "PROTOCOL_INCOMPATIBLE"
  | "SLOT_EXHAUSTED"
  | "STALE_DISPATCH"
  | "INVALID_TRANSITION"
  | "GIT_ERROR"
  | "INTERNAL_ERROR";

const HTTP_STATUS_MAP: Record<VaelErrorCode, number> = {
  VALIDATION_ERROR: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  STALE_DISPATCH: 409,
  INVALID_TRANSITION: 409,
  SLOT_EXHAUSTED: 503,
  NODE_OFFLINE: 503,
  CAPABILITY_UNSUPPORTED: 501,
  PROTOCOL_INCOMPATIBLE: 426,
  GIT_ERROR: 500,
  INTERNAL_ERROR: 500,
};

const JSONRPC_CODE_MAP: Record<VaelErrorCode, number> = {
  VALIDATION_ERROR: -32602,
  UNAUTHORIZED: -32001,
  FORBIDDEN: -32003,
  NOT_FOUND: -32004,
  CONFLICT: -32009,
  STALE_DISPATCH: -32010,
  INVALID_TRANSITION: -32013,
  SLOT_EXHAUSTED: -32011,
  NODE_OFFLINE: -32012,
  CAPABILITY_UNSUPPORTED: -32014,
  PROTOCOL_INCOMPATIBLE: -32015,
  GIT_ERROR: -32020,
  INTERNAL_ERROR: -32603,
};

export interface VaelErrorI18nMeta {
  readonly key: string;
  readonly params?: Record<string, string | number>;
}

export class VaelError extends Error {
  readonly code: VaelErrorCode;
  readonly httpStatus: number;
  readonly rpcCode: number;
  readonly details?: Record<string, unknown>;
  readonly i18n?: VaelErrorI18nMeta;

  constructor(
    code: VaelErrorCode,
    message: string,
    details?: Record<string, unknown>,
    i18n?: VaelErrorI18nMeta,
  ) {
    super(message);
    this.name = "VaelError";
    this.code = code;
    this.httpStatus = HTTP_STATUS_MAP[code];
    this.rpcCode = JSONRPC_CODE_MAP[code];
    this.details = details;
    this.i18n = i18n;
  }

  toJSON(): {
    code: VaelErrorCode;
    message: string;
    details?: Record<string, unknown>;
    i18n?: VaelErrorI18nMeta;
  } {
    return {
      code: this.code,
      message: this.message,
      ...(this.details ? { details: this.details } : {}),
      ...(this.i18n ? { i18n: this.i18n } : {}),
    };
  }
}

export function isVaelError(err: unknown): err is VaelError {
  return err instanceof VaelError;
}
