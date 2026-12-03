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

const RETRY_AFTER_KEYS = ["retry_after", "retryAfter", "retry_after_seconds"];

function bodySources(body: unknown): Record<string, unknown>[] {
  const record = asRecord(body);
  return [asRecord(record.error), record, asRecord(record.details)];
}

// The registered string code: `error_code` (sent next to `code`, which holds the
// HTTP status on most /v0 bodies), else a string `code`.
export function registeredCode(body: unknown): string | undefined {
  const record = asRecord(body);
  const sources = [record, asRecord(record.error), asRecord(record.details)];
  const registered = sources.map((source) => source.error_code).find((value) => typeof value === "string" && value);
  const code = sources.slice(0, 2).map((source) => source.code).find((value) => typeof value === "string" && value);
  return typeof registered === "string" ? registered : typeof code === "string" ? code : undefined;
}

export function shouldRetrySignal(headers: HeaderSource, body: unknown): boolean | undefined {
  const header = headers?.get("x-should-retry")?.trim().toLowerCase();
  if (header === "true" || header === "false") return header === "true";
  return bodySources(body)
    .map((source) => source.retryable)
    .find((value): value is boolean => typeof value === "boolean");
}

function waitSeconds(value: unknown, now: number): number | undefined {
  if (typeof value === "number") return Number.isInteger(value) && value >= 0 ? value : undefined;
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text);
  const at = text ? Date.parse(text) : NaN;
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - now) / 1000));
}

export function retryAfterSeconds(headers: HeaderSource, body: unknown, now = Date.now()): number | undefined {
  const fromHeader = waitSeconds(headers?.get("retry-after"), now);
  if (fromHeader !== undefined) return fromHeader;
  for (const source of bodySources(body)) {
    for (const key of RETRY_AFTER_KEYS) {
      const seconds = waitSeconds(source[key], now);
      if (seconds !== undefined) return seconds;
    }
  }
  return undefined;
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
