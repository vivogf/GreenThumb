/**
 * The one shared validator for web-push endpoints (owner decision 2026-11-25, M9). Before
 * it, any anonymous account could store any endpoint and the server POSTed to it at cron
 * time — a blind SSRF (round-7 adversarial repro: the server dialed a loopback listener).
 *
 * An endpoint is sendable only when it parses as a URL, is https:, carries no credentials,
 * uses the default port, and its hostname is exactly one of the known browser push services
 * or a subdomain of one. Matching happens on the parsed hostname — never on raw-string
 * prefixes or suffixes, so `fcm.googleapis.com.evil.example` and lookalikes die here.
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

export function isAllowedWebPushEndpoint(endpoint: string): boolean {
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
  // IP literals (v4 dotted, v6 bracketed-and-normalized) are never service hosts;
  // the list holds only DNS names, so comparing against it already excludes them —
  // but localhost/lookalike single-label names die here explicitly too.
  if (!host.includes(".")) return false;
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
