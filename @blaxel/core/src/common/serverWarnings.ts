import { env } from "./env.js";
import { logger } from "./logger.js";

/**
 * Receives each distinct notice the Blaxel API sends in a `Warning: 299`
 * response header, such as a deprecation date for this SDK version.
 */
export type ServerWarningHandler = (text: string) => void;

// Bounds what a server (or a proxy in front of it) can make the SDK print or keep in memory.
const MAX_TEXT_LENGTH = 1024;
const MAX_REPORTED = 100;

const reported = new Set<string>();
let handler: ServerWarningHandler | null = null;

/**
 * Redirect or silence API warnings. By default each one goes to the logger set
 * with `logger.setLogger`, or to `console.warn` when none is set. Pass a no-op
 * to silence them, or `null` to restore the default. Setting
 * `BL_DISABLE_SERVER_WARNINGS=true` silences them regardless of the handler.
 */
export function setServerWarningHandler(next: ServerWarningHandler | null): void {
  handler = next;
}

/** Split a header value on commas that are outside quoted strings. */
function splitWarningValues(value: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quoted && ch === "\\" && i + 1 < value.length) {
      current += ch + value[++i];
      continue;
    }
    if (ch === '"') quoted = !quoted;
    if (ch === "," && !quoted) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

// RFC 7234 §5.5: warn-code SP warn-agent SP warn-text [SP warn-date]
const WARNING_VALUE = /^(\d{3}) [^\s"]+ "((?:[^"\\]|\\.)*)"(?: "[^"]*")?$/;

/** Texts of the well-formed code-299 entries in a `Warning` header value. */
export function parseServerWarnings(value: string | null): string[] {
  if (!value) return [];
  const texts: string[] = [];
  for (const part of splitWarningValues(value)) {
    const match = WARNING_VALUE.exec(part.trim());
    if (!match || match[1] !== "299") continue;
    const text = match[2].replace(/\\(.)/g, "$1");
    // Printable ASCII only: no control characters or escape sequences reach a terminal.
    if (!text || text.length > MAX_TEXT_LENGTH || !/^[\x20-\x7e]+$/.test(text)) continue;
    texts.push(text);
  }
  return texts;
}

function emit(text: string) {
  if (handler) {
    handler(text);
  } else if (logger.hasLogger()) {
    logger.warn(`Blaxel API warning: ${text}`);
  } else {
    // The one place the SDK prints unprompted: these notices (e.g. an SDK
    // version that stops working on a date) must reach users who set no logger.
    console.warn(`Blaxel API warning: ${text}`);
  }
}

/** Report each new `Warning: 299` text in `headers`, once per process. */
export function reportServerWarnings(headers: Headers): void {
  if (env.BL_DISABLE_SERVER_WARNINGS === "true") return;
  for (const text of parseServerWarnings(headers.get("warning"))) {
    if (reported.has(text) || reported.size >= MAX_REPORTED) continue;
    reported.add(text);
    try {
      emit(text);
    } catch {
      // A failing handler or logger must not fail the API call.
    }
  }
}
