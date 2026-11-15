import { test } from "node:test";
import assert from "node:assert/strict";
import { listenOptions } from "./listen";

test("linux listens with reusePort, as on the prod VPS", () => {
  assert.deepEqual(listenOptions({}, "linux"), { port: 5000, host: "0.0.0.0", reusePort: true });
});

test("macOS and other platforms listen without reusePort", () => {
  for (const platform of ["darwin", "win32", "freebsd"] as NodeJS.Platform[]) {
    const options = listenOptions({}, platform);
    assert.equal("reusePort" in options, false, platform);
    assert.deepEqual(options, { port: 5000, host: "0.0.0.0" });
  }
});

test("PORT and HOST come from the environment", () => {
  assert.deepEqual(listenOptions({ PORT: "5100", HOST: "127.0.0.1" }, "darwin"), { port: 5100, host: "127.0.0.1" });
  assert.deepEqual(listenOptions({ PORT: "5100", HOST: "" }, "linux"), { port: 5100, host: "", reusePort: true });
});
