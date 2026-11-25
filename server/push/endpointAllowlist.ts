import { parse as legacyUrlParse } from "node:url";

/**
 * The one shared validator for web-push endpoints (owner decision 2026-11-25, M9). Before
 * it, any anonymous account could store any endpoint and the server POSTed to it at cron
 * time — a blind SSRF (round-7 adversarial repro: the server dialed a loopback listener).
 *
 * An endpoint is sendable only when it is a plain string that parses as a URL, is https:,
 * carries no credentials, uses the default port, and its hostname is exactly one of the
 * known browser push services or a subdomain of one. Matching happens on the parsed
 * hostname — never on raw-string prefixes or suffixes, so `fcm.googleapis.com.evil.example`
 * and lookalikes die here.
 *
 * Two parser-differential defenses, both live-reproduced as bypasses in round 1 of this
 * feature's review (the crafted endpoint validated while web-push dialed 127.0.0.1:443):
 * 1. The validator and the sender must agree on the host. web-push reparses the stored
 *    string with legacy `url.parse` (node_modules/web-push/src/web-push-lib.js:348), while
 *    this validator uses WHATWG `new URL`. The two parsers disagree on percent-encoded or
 *    unusual-authority input (`%2e`, `%66`, `;`, backtick, braces, backslashes) — legacy
 *    keeps the authority raw, WHATWG percent-decodes it into the host. So the endpoint is
 *    accepted only when BOTH parsers produce the exact same hostname.
 * 2. The hostname must be strict ASCII DNS labels (letters, digits, hyphens; no empty
 *    labels, no leading/trailing hyphens, no underscores or other bytes). Real browser
 *    endpoints are always clean ASCII URLs, so this loses nothing legitimate.
 *
 * The web-push library (checked at node_modules/web-push/src/web-push-lib.js:369) uses a
 * bare https.request and treats every non-2xx as an error: it never follows redirects,
 * so a validated host cannot bounce the request to an internal one.
 */

/** The browser push services, as exact hostnames. Subdomains of these are also allowed. */
const ALLOWED_PUSH_HOSTS = [
  "fcm.googleapis.com", // Chrome (current)
  "android.googleapis.com", // Chrome (legacy GCM endpoint format)
  "push.services.mozilla.com", // Firefox — real endpoints live on updates.push.services.mozilla.com
  "push.apple.com", // Safari — real endpoints live on web.push.apple.com
  "notify.windows.com", // Edge — real endpoints live on wns2-*.notify.windows.com
];

/** One DNS label: 1-63 chars, letters/digits/hyphens, not starting or ending with a hyphen. */
const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

function isStrictDnsHostname(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  return host.split(".").every((label) => DNS_LABEL.test(label));
}

export function isAllowedWebPushEndpoint(endpoint: string): boolean {
  // Plain strings only — anything else (arrays, objects with toString) must not be
  // silently coerced by the URL constructor into something its author did not write.
  if (typeof endpoint !== "string") return false;
  // Real browser endpoints are clean ASCII URLs: no backslashes, no percent signs in the
  // authority. Backslashes are path delimiters for WHATWG but literal bytes almost
  // everywhere else — both parsers happen to agree on the host today, but the input
  // class is dead weight and future parser drift must never matter for it.
  if (endpoint.includes("\\")) return false;
  // The authority must carry no percent-encoding either: percent bytes are exactly what
  // the two parsers treat differently, and no real push service encodes its hostname.
  const authority = /^https:\/\/([^/?#]*)/.exec(endpoint)?.[1];
  if (authority === undefined || authority.includes("%")) return false;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  if (url.username !== "" || url.password !== "") return false;
  // WHATWG normalizes an explicit default port away, so a non-empty port is never 443.
  if (url.port !== "") return false;
  const host = url.hostname;
  // Parser agreement: web-push will connect to whatever legacy url.parse sees, so the
  // validated host is only the effective host when both parsers name the same one.
  // Both parsers lowercase, so real (uppercase-typed or not) service endpoints agree.
  let legacyHost: string | null;
  try {
    legacyHost = legacyUrlParse(endpoint).hostname;
  } catch {
    return false;
  }
  if (legacyHost !== host) return false;
  // IP literals (v4 dotted, v6 bracketed-and-normalized) are never service hosts; the
  // service list holds only DNS names, so comparing against it already excludes them —
  // but strict DNS-label syntax also kills the underscore/control-character variants.
  if (!host.includes(".")) return false;
  if (!isStrictDnsHostname(host)) return false;
  return ALLOWED_PUSH_HOSTS.some((service) => host === service || host.endsWith(`.${service}`));
}

export type WebPushSendResult = "sent" | "skipped";

/**
 * The send seam shared by the cron loop and the test-notification route: rows that fail
 * the validator get no request; they are never deleted (no data change — a row can only
 * be invalid when it predates the validator). Logging happens at the call sites, which
 * know their context: the test route logs its single skip, the cron logs one aggregated
 * count after the loop — always without URLs.
 */
export async function sendWebPushIfAllowed(
  send: () => Promise<unknown>,
  endpoint: string,
): Promise<WebPushSendResult> {
  if (!isAllowedWebPushEndpoint(endpoint)) {
    return "skipped";
  }
  await send();
  return "sent";
}
