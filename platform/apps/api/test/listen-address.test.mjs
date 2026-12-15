// The API's listen address. Every doc, script, nginx config and the web build (NEXT_PUBLIC_API_URL default)
// expect the API on :8091 — so a server started without API_PORT must land there too, not on a port
// nothing points at.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { listenAddress } = require("../dist/main.js");

test("defaults to 127.0.0.1:8091 when nothing is set", () => {
  assert.deepEqual(listenAddress({}), { port: 8091, host: "127.0.0.1" });
});

test("API_PORT and API_HOST override the defaults", () => {
  assert.deepEqual(listenAddress({ API_PORT: "9001", API_HOST: "0.0.0.0" }), { port: 9001, host: "0.0.0.0" });
});

test("a malformed or out-of-range API_PORT falls back to 8091 instead of binding a random port", () => {
  for (const bad of ["", "abc", "0", "-1", "70000", "80.5"]) {
    assert.equal(listenAddress({ API_PORT: bad }).port, 8091, `API_PORT=${JSON.stringify(bad)}`);
  }
});
