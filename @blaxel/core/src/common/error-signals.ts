export const REQUEST_ID_HEADERS = ["x-cf-request-id", "x-amz-cf-id", "cf-ray"] as const;

type HeaderSource = { get(name: string): string | null } | undefined;

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

export function requestIdFromHeaders(headers: HeaderSource): string | undefined {
  for (const name of REQUEST_ID_HEADERS) {
    const value = headers?.get(name);
    if (value) return value;
  }
  return undefined;
}

export function shouldRetrySignal(headers: HeaderSource, body: unknown): boolean | undefined {
  const header = headers?.get("x-should-retry")?.trim().toLowerCase();
  if (header === "true" || header === "false") return header === "true";
  const retryable = asRecord(body).retryable;
  return typeof retryable === "boolean" ? retryable : undefined;
}

export function retryAfterSeconds(headers: HeaderSource, body: unknown, now = Date.now()): number | undefined {
  const value = headers?.get("retry-after")?.trim();
  if (value && /^\d+$/.test(value)) return Number(value);
  const at = value ? Date.parse(value) : NaN;
  if (!Number.isNaN(at)) return Math.max(0, Math.ceil((at - now) / 1000));
  const fromBody = asRecord(body).retry_after;
  return typeof fromBody === "number" && fromBody >= 0 ? fromBody : undefined;
}

export function isEdgeBlock(body: unknown, headers: HeaderSource): boolean {
  if (headers?.get("x-blaxel-error-code") === "REQUEST_BLOCKED") return true;
  if (typeof body === "string") return /request blocked/i.test(body);
  const record = asRecord(body);
  const nested = asRecord(record.error);
  return [record.error_code, record.code, nested.error_code, nested.code].includes("REQUEST_BLOCKED");
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export function isEdgeBlockResponse(bodyText: string, headers: HeaderSource): boolean {
  return isEdgeBlock(parseJson(bodyText), headers);
}
