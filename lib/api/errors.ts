// Everything the REST API says no with, in one shape:
// { "error": { "code", "message", "param"? } }. docs/api.md lists the codes.

export const ERROR_CODES = {
  invalid_json: 400,
  unauthorized: 401,
  read_only: 403,
  not_found: 404,
  method_not_allowed: 405,
  too_large: 413,
  invalid_request: 422,
  refused: 422,
  rate_limited: 429,
  internal: 500,
  unavailable: 503,
} as const;
export type ErrorCode = keyof typeof ERROR_CODES;

export class ApiError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    /** The parameter or field at fault, as the caller named it: "amountCents", "lines.0.accountCode". */
    readonly param?: string,
    readonly headers: Record<string, string> = {}
  ) {
    super(message);
  }

  get status(): number {
    return ERROR_CODES[this.code];
  }
}
