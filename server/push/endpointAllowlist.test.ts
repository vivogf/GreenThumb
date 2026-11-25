import { test } from "node:test";
import assert from "node:assert/strict";
import { isAllowedWebPushEndpoint, sendWebPushIfAllowed } from "./endpointAllowlist";

// The SSRF contract (owner decision 2026-11-25): a web-push endpoint is sendable only when
// it parses as a URL, is https, carries no credentials, uses the default port, and its
// hostname is one of the known browser push services or a subdomain of one. Everything
// else is rejected — matching on the parsed hostname, never on raw-string prefixes.

test("rejects non-https endpoints", () => {
  assert.equal(isAllowedWebPushEndpoint("http://fcm.googleapis.com/push/x"), false);
  assert.equal(isAllowedWebPushEndpoint("http://127.0.0.1/latest/meta-data"), false);
  assert.equal(isAllowedWebPushEndpoint("ftp://fcm.googleapis.com/x"), false);
});

test("rejects IP literals, localhost and non-URL input", () => {
  assert.equal(isAllowedWebPushEndpoint("https://127.0.0.1/x"), false);
  assert.equal(isAllowedWebPushEndpoint("https://[::1]/x"), false);
  assert.equal(isAllowedWebPushEndpoint("https://localhost/x"), false);
  assert.equal(isAllowedWebPushEndpoint("not-a-url-at-all"), false);
  assert.equal(isAllowedWebPushEndpoint(""), false);
  assert.equal(isAllowedWebPushEndpoint("https://10.0.0.1/x"), false);
  assert.equal(isAllowedWebPushEndpoint("https://169.254.169.254/latest/meta-data"), false);
});

test("rejects unknown hosts and lookalike domains", () => {
  assert.equal(isAllowedWebPushEndpoint("https://evil.example/x"), false);
  // Suffix lookalike: the hostname merely ENDS with a service name but belongs to evil.example.
  assert.equal(isAllowedWebPushEndpoint("https://fcm.googleapis.com.evil.example/x"), false);
  // Path lookalike: the service name in the path means nothing.
  assert.equal(isAllowedWebPushEndpoint("https://evil.example/fcm.googleapis.com"), false);
});

test("rejects credentials and non-default ports even on real service hosts", () => {
  assert.equal(isAllowedWebPushEndpoint("https://user@fcm.googleapis.com/x"), false);
  assert.equal(isAllowedWebPushEndpoint("https://user:pass@fcm.googleapis.com/x"), false);
  assert.equal(isAllowedWebPushEndpoint("https://fcm.googleapis.com:8443/x"), false);
});

test("rejects WHATWG/legacy parser-mismatch endpoints (the live round-1 SSRF bypass)", () => {
  // web-push reparses the stored string with legacy url.parse, so validation is only sound
  // when BOTH parsers see the same host. new URL percent-decodes the authority, url.parse
  // does not — the mismatch let https://127.0.0.1%2efcm.googleapis.com/x validate as a
  // service subdomain while the library dialed 127.0.0.1:443 (both reviewers, live repro).
  assert.equal(isAllowedWebPushEndpoint("https://127.0.0.1%2efcm.googleapis.com/x"), false);
  assert.equal(isAllowedWebPushEndpoint("https://evil.example%2efcm.googleapis.com/x"), false);
  assert.equal(isAllowedWebPushEndpoint("https://169.254.169.254%2efcm.googleapis.com/x"), false);
  assert.equal(isAllowedWebPushEndpoint("https://%66cm.googleapis.com/x"), false, "percent-encoded letters in the authority");
  assert.equal(isAllowedWebPushEndpoint("https://127.0.0.1;.fcm.googleapis.com/x"), false, "semicolon authority variant");
  assert.equal(isAllowedWebPushEndpoint("https://127.0.0.1`.fcm.googleapis.com/x"), false, "backtick authority variant");
  assert.equal(isAllowedWebPushEndpoint("https://127.0.0.1{.fcm.googleapis.com/x"), false, "brace authority variant");
  assert.equal(isAllowedWebPushEndpoint("https:\\fcm.googleapis.com\\x"), false, "backslash variant");
  assert.equal(isAllowedWebPushEndpoint("https:///fcm.googleapis.com/x"), false, "empty authority");
});

test("rejects non-string input instead of coercing it", () => {
  assert.equal(isAllowedWebPushEndpoint(["https://fcm.googleapis.com/x"] as any), false);
  assert.equal(isAllowedWebPushEndpoint({ toString: () => "https://fcm.googleapis.com/x" } as any), false);
  assert.equal(isAllowedWebPushEndpoint(42 as any), false);
  assert.equal(isAllowedWebPushEndpoint(null as any), false);
  assert.equal(isAllowedWebPushEndpoint(undefined as any), false);
});

test("rejects hostnames that are not strict DNS labels even when both parsers agree", () => {
  // Underscores, spaces, control characters: never legitimate push-service names.
  assert.equal(isAllowedWebPushEndpoint("https://fcm_googleapis.com/x"), false, "unknown host anyway — sanity");
  assert.equal(isAllowedWebPushEndpoint("https://updates.push_services_mozilla.com/x"), false);
  assert.equal(isAllowedWebPushEndpoint("https://web .push.apple.com/x"), false);
});

test("accepts real-looking endpoints of every browser push service", () => {
  // Chrome / FCM
  assert.equal(isAllowedWebPushEndpoint("https://fcm.googleapis.com/fcm/send/dGhpcyBpcyBhIHRva2Vu"), true);
  assert.equal(isAllowedWebPushEndpoint("https://android.googleapis.com/gcm/send/some-token"), true);
  // Firefox / Mozilla — the canonical host is a subdomain of push.services.mozilla.com
  assert.equal(isAllowedWebPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/some-token"), true);
  assert.equal(isAllowedWebPushEndpoint("https://push.services.mozilla.com/wpush/v2/some-token"), true);
  // Safari / Apple
  assert.equal(isAllowedWebPushEndpoint("https://web.push.apple.com/QDk2SomeTokenLooksLikeBase64"), true);
  // Edge / Windows — instances live on numbered subdomains
  assert.equal(isAllowedWebPushEndpoint("https://wns2-par02p.notify.windows.com/w/?token=some-token"), true);
  assert.equal(isAllowedWebPushEndpoint("https://notify.windows.com/w/?token=some-token"), true);
  // Explicit default port is still the default port
  assert.equal(isAllowedWebPushEndpoint("https://fcm.googleapis.com:443/fcm/send/x"), true);
});

test("subdomains of service hosts are allowed, sibling domains are not", () => {
  assert.equal(isAllowedWebPushEndpoint("https://wns2-db5.notify.windows.com/w/?token=x"), true);
  assert.equal(isAllowedWebPushEndpoint("https://notfcm.googleapis.com/x"), false, "googleapis.com itself is not in the list");
  assert.equal(isAllowedWebPushEndpoint("https://googleapis.com/x"), false);
});

// The send seam shared by the cron loop and the test-notification route: the sender mock
// must never fire for a rejected endpoint and exactly once for an allowed one.

test("sendWebPushIfAllowed never calls the sender for a rejected endpoint", async () => {
  let calls = 0;
  const result = await sendWebPushIfAllowed(
    async () => { calls++; },
    "https://127.0.0.1:9878/ssrf-probe",
  );
  assert.equal(result, "skipped");
  assert.equal(calls, 0, "the sender never fires");
});

test("sendWebPushIfAllowed calls the sender exactly once for an allowed endpoint", async () => {
  let calls = 0;
  const result = await sendWebPushIfAllowed(
    async () => { calls++; },
    "https://fcm.googleapis.com/fcm/send/valid-looking-token",
  );
  assert.equal(result, "sent");
  assert.equal(calls, 1);
});

test("sendWebPushIfAllowed propagates a sender failure (the caller's expiry handling depends on it)", async () => {
  const boom = Object.assign(new Error("gone"), { statusCode: 410 });
  await assert.rejects(
    sendWebPushIfAllowed(async () => { throw boom; }, "https://fcm.googleapis.com/fcm/send/x"),
    (err: any) => err.statusCode === 410,
  );
});

// Wiring pins, same evidence style as push/logoutDeleteOrder.test.ts: the validator must
// sit in front of every store-and-send path. The behavioral proof for the cron/test paths
// is the mocked-sender seam above; these prove the routes actually use it.

import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROUTES = readFileSync(join(import.meta.dirname, "..", "routes.ts"), "utf8");

test("the subscribe route rejects before saving, inside the same error shape", () => {
  const subscribeAt = ROUTES.indexOf('app.post("/api/push/subscribe"');
  assert.notEqual(subscribeAt, -1);
  const chunk = ROUTES.slice(subscribeAt, subscribeAt + 3000);
  const validateAt = chunk.indexOf("isAllowedWebPushEndpoint(endpoint)");
  const saveAt = chunk.indexOf("storage.savePushSubscription(");
  assert.notEqual(validateAt, -1, "the route validates the endpoint");
  assert.notEqual(saveAt, -1);
  assert.ok(validateAt < saveAt, "validation precedes the store call — nothing invalid is ever written");
});

test("the cron send goes through the allowlist seam", () => {
  const cronAt = ROUTES.indexOf('app.post("/api/push/check-plants"');
  assert.notEqual(cronAt, -1);
  const chunk = ROUTES.slice(cronAt, cronAt + 12000);
  // The web pass is delegated to the extracted batch (behavior-tested in webCronBatch.test.ts);
  // routes.ts itself must not loop over web subscriptions inline anymore.
  assert.ok(chunk.includes("sendWebReminderBatch("), "the cron web send uses the extracted batch");
  assert.ok(!chunk.includes("sendWebPushIfAllowed("), "no inline seam bypass in the route");
  const batch = readFileSync(new URL("./webCronBatch.ts", import.meta.url), "utf8");
  const webSendAt = batch.indexOf("deps.send(");
  const seamAt = batch.indexOf("sendWebPushIfAllowed(");
  assert.notEqual(seamAt, -1, "the batch sends through the seam");
  assert.ok(seamAt < webSendAt, "the seam wraps the raw sender");
});

test("exactly two webpush.sendNotification call sites exist, both behind the gate", () => {
  // One inside the cron seam closure (proven wrapped by the pin above), one in the
  // test-notification wiring (the injected sender of createTestNotificationHandler,
  // whose handler gates through the same seam — unit-tested in testNotification.test.ts).
  // A third call site appearing means someone added an ungated send.
  const hits = ROUTES.split("\n").filter((line) => line.includes("webpush.sendNotification("));
  assert.equal(hits.length, 2, `expected 2 gated call sites: ${hits.map((l) => l.trim()).join(" | ")}`);
});
