import { test } from "node:test";
import assert from "node:assert/strict";
import { photoConfigFromEnv, R2PhotoStore } from "./store";

const base = {
  R2_ACCESS_KEY_ID: "ak",
  R2_SECRET_ACCESS_KEY: "sk",
  R2_BUCKET_PHOTOS: "bucket",
  PHOTO_PUBLIC_BASE_URL: "http://10.0.2.2:5100/photos/",
};

async function resolvedEndpoint(env: NodeJS.ProcessEnv) {
  const config = photoConfigFromEnv(env);
  assert.ok(config, "photo config expected");
  const store = new R2PhotoStore(config);
  const ep = await store["client"].config.endpoint!();
  return { config, ep };
}

test("R2_ENDPOINT points the S3 client at that host, port and protocol", async () => {
  const { config, ep } = await resolvedEndpoint({ ...base, R2_ACCOUNT_ID: "acc", R2_ENDPOINT: "http://127.0.0.1:9100" });
  assert.equal(config.endpoint, "http://127.0.0.1:9100");
  assert.equal(ep.hostname, "127.0.0.1");
  assert.equal(ep.port, 9100);
  assert.equal(ep.protocol, "http:");
});

test("without R2_ENDPOINT the S3 client uses the R2 host of R2_ACCOUNT_ID", async () => {
  const { config, ep } = await resolvedEndpoint({ ...base, R2_ACCOUNT_ID: "acc123" });
  assert.equal(config.endpoint, "https://acc123.eu.r2.cloudflarestorage.com");
  assert.equal(ep.hostname, "acc123.eu.r2.cloudflarestorage.com");
  assert.equal(ep.protocol, "https:");
  assert.equal(ep.port, undefined);
});

test("an empty R2_ENDPOINT behaves like an unset one", async () => {
  for (const R2_ENDPOINT of ["", "   "]) {
    const { config, ep } = await resolvedEndpoint({ ...base, R2_ACCOUNT_ID: "acc123", R2_ENDPOINT });
    assert.equal(config.endpoint, "https://acc123.eu.r2.cloudflarestorage.com");
    assert.equal(ep.hostname, "acc123.eu.r2.cloudflarestorage.com");
  }
});

test("R2_ACCOUNT_ID is optional only when R2_ENDPOINT is set", () => {
  assert.equal(photoConfigFromEnv({ ...base }), null);
  assert.equal(photoConfigFromEnv({ ...base, R2_ENDPOINT: "" }), null);
  assert.equal(photoConfigFromEnv({ ...base, R2_ENDPOINT: "http://127.0.0.1:9100" })?.endpoint, "http://127.0.0.1:9100");
});

test("the other R2 values and the public base URL stay required", () => {
  const full = { ...base, R2_ENDPOINT: "http://127.0.0.1:9100" } as Record<string, string>;
  for (const name of Object.keys(base)) {
    const env = { ...full };
    delete env[name];
    assert.equal(photoConfigFromEnv(env), null, `${name} missing`);
  }
  assert.equal(photoConfigFromEnv(full)?.publicBaseUrl, "http://10.0.2.2:5100/photos");
});
