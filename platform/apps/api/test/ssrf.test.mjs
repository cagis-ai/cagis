import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  isPrivateAddr,
  assertPublicHttps,
  assertPublicHost,
  guardedLookup,
  ssrfSafeFetch,
} = require("../dist/common/ssrf.js");

// ─────────────────────────────────────────────────────────────────────────────
// isPrivateAddr — IPv4 ranges
// ─────────────────────────────────────────────────────────────────────────────

test("isPrivateAddr: 127.0.0.0/8 loopback is private", () => {
  assert.equal(isPrivateAddr("127.0.0.1"), true);
  assert.equal(isPrivateAddr("127.255.255.254"), true);
  assert.equal(isPrivateAddr("127.0.0.0"), true);
});

test("isPrivateAddr: 10.0.0.0/8 is private", () => {
  assert.equal(isPrivateAddr("10.0.0.1"), true);
  assert.equal(isPrivateAddr("10.255.255.255"), true);
});

test("isPrivateAddr: 172.16.0.0/12 is private, 172.15 and 172.32 are not", () => {
  assert.equal(isPrivateAddr("172.16.0.1"), true);
  assert.equal(isPrivateAddr("172.31.255.255"), true);
  assert.equal(isPrivateAddr("172.15.0.1"), false);
  assert.equal(isPrivateAddr("172.32.0.1"), false);
});

test("isPrivateAddr: 192.168.0.0/16 is private", () => {
  assert.equal(isPrivateAddr("192.168.0.1"), true);
  assert.equal(isPrivateAddr("192.168.255.255"), true);
  assert.equal(isPrivateAddr("192.169.0.1"), false);
});

test("isPrivateAddr: 169.254.0.0/16 link-local incl. cloud metadata", () => {
  assert.equal(isPrivateAddr("169.254.0.1"), true);
  assert.equal(isPrivateAddr("169.254.169.254"), true); // AWS/GCP/Azure metadata
  assert.equal(isPrivateAddr("169.253.0.1"), false);
});

test("isPrivateAddr: 0.0.0.0 / 0.x is private", () => {
  assert.equal(isPrivateAddr("0.0.0.0"), true);
  assert.equal(isPrivateAddr("0.1.2.3"), true);
});

test("isPrivateAddr: CGNAT 100.64.0.0/10 is private, edges public", () => {
  assert.equal(isPrivateAddr("100.64.0.1"), true);
  assert.equal(isPrivateAddr("100.127.255.255"), true);
  assert.equal(isPrivateAddr("100.63.255.255"), false);
  assert.equal(isPrivateAddr("100.128.0.1"), false);
});

test("isPrivateAddr: multicast / reserved 224+ is private", () => {
  assert.equal(isPrivateAddr("224.0.0.1"), true);
  assert.equal(isPrivateAddr("239.255.255.255"), true);
  assert.equal(isPrivateAddr("255.255.255.255"), true);
  assert.equal(isPrivateAddr("223.255.255.255"), false);
});

test("isPrivateAddr: public IPv4 is not private", () => {
  assert.equal(isPrivateAddr("8.8.8.8"), false);
  assert.equal(isPrivateAddr("1.1.1.1"), false);
  assert.equal(isPrivateAddr("93.184.216.34"), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// isPrivateAddr — IPv6
// ─────────────────────────────────────────────────────────────────────────────

test("isPrivateAddr: ::1 loopback and :: unspecified are private", () => {
  assert.equal(isPrivateAddr("::1"), true);
  assert.equal(isPrivateAddr("::"), true);
});

test("isPrivateAddr: fc00::/7 ULA (fc.. / fd..) is private", () => {
  assert.equal(isPrivateAddr("fc00::1"), true);
  assert.equal(isPrivateAddr("fd12:3456:789a::1"), true);
});

test("isPrivateAddr: fe80::/10 link-local is private", () => {
  assert.equal(isPrivateAddr("fe80::1"), true);
  assert.equal(isPrivateAddr("fe90::1"), true);
  assert.equal(isPrivateAddr("fea0::1"), true);
  assert.equal(isPrivateAddr("feb0::1"), true);
});

test("isPrivateAddr: public IPv6 is not private", () => {
  assert.equal(isPrivateAddr("2001:4860:4860::8888"), false); // Google DNS v6
  assert.equal(isPrivateAddr("2606:4700:4700::1111"), false); // Cloudflare v6
});

test("isPrivateAddr: IPv6 bracket stripping", () => {
  assert.equal(isPrivateAddr("[::1]"), true);
  assert.equal(isPrivateAddr("[fe80::1]"), true);
  assert.equal(isPrivateAddr("[2001:4860:4860::8888]"), false);
});

test("isPrivateAddr: IPv6 zone id (%scope) is stripped", () => {
  assert.equal(isPrivateAddr("fe80::1%eth0"), true);
  assert.equal(isPrivateAddr("[fe80::1%eth0]"), true);
});

test("isPrivateAddr: uppercase IPv6 normalized to lowercase", () => {
  assert.equal(isPrivateAddr("FE80::1"), true);
  assert.equal(isPrivateAddr("FD00::1"), true);
});

// ─────────────────────────────────────────────────────────────────────────────
// isPrivateAddr — embedded IPv4 in IPv6 (mapped / compat / NAT64)
// ─────────────────────────────────────────────────────────────────────────────

test("isPrivateAddr: IPv4-mapped ::ffff: dotted form range-checked", () => {
  assert.equal(isPrivateAddr("::ffff:169.254.169.254"), true); // metadata via mapped
  assert.equal(isPrivateAddr("::ffff:127.0.0.1"), true);
  assert.equal(isPrivateAddr("::ffff:10.0.0.1"), true);
  assert.equal(isPrivateAddr("::ffff:8.8.8.8"), false); // mapped public stays public
});

test("isPrivateAddr: IPv4-mapped ::ffff: hex hextet form range-checked", () => {
  // ::ffff:a9fe:a9fe == 169.254.169.254
  assert.equal(isPrivateAddr("::ffff:a9fe:a9fe"), true);
  // ::ffff:7f00:1 == 127.0.0.1
  assert.equal(isPrivateAddr("::ffff:7f00:1"), true);
  // ::ffff:0808:0808 == 8.8.8.8 (public)
  assert.equal(isPrivateAddr("::ffff:0808:0808"), false);
});

test("isPrivateAddr: IPv4-compatible ::/96 hex form range-checked", () => {
  // ::a9fe:a9fe == 169.254.169.254 embedded compatible
  assert.equal(isPrivateAddr("::a9fe:a9fe"), true);
  // ::0808:0808 == 8.8.8.8 → public
  assert.equal(isPrivateAddr("::808:808"), false);
});

test("isPrivateAddr: NAT64 64:ff9b::/96 embedded IPv4 range-checked", () => {
  // 64:ff9b::169.254.169.254 (metadata via NAT64)
  assert.equal(isPrivateAddr("64:ff9b::169.254.169.254"), true);
  assert.equal(isPrivateAddr("64:ff9b::a9fe:a9fe"), true);
  // 64:ff9b::8.8.8.8 → public
  assert.equal(isPrivateAddr("64:ff9b::8.8.8.8"), false);
});

// ─────────────────────────────────────────────────────────────────────────────
// isPrivateAddr — non-IP / malformed inputs fail CLOSED (return true = unsafe)
// ─────────────────────────────────────────────────────────────────────────────

test("isPrivateAddr: non-IP strings are treated as unsafe (fail closed)", () => {
  assert.equal(isPrivateAddr("example.com"), true);
  assert.equal(isPrivateAddr("not-an-ip"), true);
  assert.equal(isPrivateAddr(""), true);
  assert.equal(isPrivateAddr("999.999.999.999"), true);
  assert.equal(isPrivateAddr("::gggg"), true); // unparseable v6 → not recognized IP
});

// ─────────────────────────────────────────────────────────────────────────────
// assertPublicHttps
// ─────────────────────────────────────────────────────────────────────────────

async function rejectsWith(promise, re) {
  await assert.rejects(promise, (e) => {
    assert.match(String(e.message), re);
    return true;
  });
}

test("assertPublicHttps: non-URL throws 'not a valid URL'", async () => {
  await rejectsWith(assertPublicHttps("not a url", "issuer"), /issuer is not a valid URL/);
  await rejectsWith(assertPublicHttps("", "issuer"), /not a valid URL/);
});

test("assertPublicHttps: http:// is rejected (must use https)", async () => {
  await rejectsWith(assertPublicHttps("http://example.com"), /must use https/);
});

test("assertPublicHttps: non-http protocols rejected", async () => {
  await rejectsWith(assertPublicHttps("ftp://example.com"), /must use https/);
  await rejectsWith(assertPublicHttps("file:///etc/passwd"), /must use https/);
});

test("assertPublicHttps: localhost and internal suffixes are rejected", async () => {
  await rejectsWith(assertPublicHttps("https://localhost"), /host is not allowed/);
  await rejectsWith(assertPublicHttps("https://foo.localhost"), /host is not allowed/);
  await rejectsWith(assertPublicHttps("https://svc.local"), /host is not allowed/);
  await rejectsWith(assertPublicHttps("https://api.internal"), /host is not allowed/);
});

test("assertPublicHttps: private IP literal rejected without DNS", async () => {
  await rejectsWith(assertPublicHttps("https://127.0.0.1"), /non-public address/);
  await rejectsWith(assertPublicHttps("https://169.254.169.254"), /non-public address/);
  await rejectsWith(assertPublicHttps("https://[::1]"), /non-public address/);
  await rejectsWith(assertPublicHttps("https://10.0.0.5"), /non-public address/);
});

test("assertPublicHttps: public IP literal resolves synchronously (no throw)", async () => {
  await assert.doesNotReject(assertPublicHttps("https://8.8.8.8"));
  await assert.doesNotReject(assertPublicHttps("https://[2001:4860:4860::8888]"));
});

test("assertPublicHttps: unresolvable host throws 'could not be resolved'", async () => {
  await rejectsWith(
    assertPublicHttps("https://nonexistent.invalid-tld-zzz." + "cagis-test", "issuer"),
    /could not be resolved|non-public address/,
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// assertPublicHost (no protocol)
// ─────────────────────────────────────────────────────────────────────────────

test("assertPublicHost: empty host required", async () => {
  await rejectsWith(assertPublicHost("", "collector"), /collector is required/);
  await rejectsWith(assertPublicHost(null, "collector"), /required/);
  await rejectsWith(assertPublicHost(undefined), /required/);
});

test("assertPublicHost: localhost/.local/.internal rejected", async () => {
  await rejectsWith(assertPublicHost("localhost"), /not allowed/);
  await rejectsWith(assertPublicHost("box.local"), /not allowed/);
  await rejectsWith(assertPublicHost("svc.internal"), /not allowed/);
});

test("assertPublicHost: private IP literal rejected, public IP accepted", async () => {
  await rejectsWith(assertPublicHost("127.0.0.1"), /non-public address/);
  await rejectsWith(assertPublicHost("[::1]"), /non-public address/);
  await assert.doesNotReject(assertPublicHost("8.8.8.8"));
});

test("assertPublicHost: unresolvable host throws", async () => {
  await rejectsWith(
    assertPublicHost("does-not-exist.invalid-tld-zzz.cagis-test"),
    /could not be resolved|non-public address/,
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// guardedLookup — connect-time DNS guard
// ─────────────────────────────────────────────────────────────────────────────

test("guardedLookup: propagates DNS errors", () => {
  const lookup = guardedLookup(false);
  // stub-free: use a hostname that won't resolve
  return new Promise((resolve) => {
    lookup("nx.invalid-tld-zzz.cagis-test", { all: false }, (err) => {
      assert.ok(err); // resolution failed
      resolve();
    });
  });
});

test("guardedLookup: public address passes when allowPrivate=false", () => {
  const lookup = guardedLookup(false);
  return new Promise((resolve) => {
    // 8.8.8.8 is a literal; dns.lookup returns it directly as public
    lookup("8.8.8.8", { all: false }, (err, address) => {
      assert.equal(err, null);
      assert.equal(address, "8.8.8.8");
      resolve();
    });
  });
});

test("guardedLookup: private address blocked when allowPrivate=false", () => {
  const lookup = guardedLookup(false);
  return new Promise((resolve) => {
    lookup("127.0.0.1", { all: false }, (err) => {
      assert.ok(err);
      assert.match(String(err.message), /non-public address/);
      resolve();
    });
  });
});

test("guardedLookup: private address ALLOWED when allowPrivate=true", () => {
  const lookup = guardedLookup(true);
  return new Promise((resolve) => {
    lookup("127.0.0.1", { all: false }, (err, address) => {
      assert.equal(err, null);
      assert.equal(address, "127.0.0.1");
      resolve();
    });
  });
});

test("guardedLookup: private in an {all:true} array is blocked", () => {
  const lookup = guardedLookup(false);
  return new Promise((resolve) => {
    // ::1 resolves to a single array entry with all:true
    lookup("::1", { all: true }, (err) => {
      assert.ok(err);
      assert.match(String(err.message), /non-public address/);
      resolve();
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ssrfSafeFetch — validation branches
// ─────────────────────────────────────────────────────────────────────────────

test("ssrfSafeFetch: invalid URL rejects", async () => {
  await rejectsWith(ssrfSafeFetch("::::not a url"), /not a valid URL/);
});

test("ssrfSafeFetch: http rejected when allowPrivate=false (must use https)", async () => {
  await rejectsWith(ssrfSafeFetch("http://example.com"), /must use https/);
});

test("ssrfSafeFetch: non-http(s) rejected even with allowPrivate", async () => {
  await rejectsWith(
    ssrfSafeFetch("ftp://example.com", { allowPrivate: true }),
    /must be http\(s\)/,
  );
});

test("ssrfSafeFetch: private IP literal https rejected when allowPrivate=false", async () => {
  await rejectsWith(ssrfSafeFetch("https://127.0.0.1/x"), /non-public address/);
  await rejectsWith(ssrfSafeFetch("https://[::1]/x"), /non-public address/);
  await rejectsWith(ssrfSafeFetch("https://169.254.169.254/latest"), /non-public address/);
});

test("ssrfSafeFetch: allowPrivate permits http to a real loopback server", async () => {
  const server = http.createServer((req, res) => {
    res.statusCode = 200;
    res.end("ok-body");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    const resp = await ssrfSafeFetch(`http://127.0.0.1:${port}/hello`, { allowPrivate: true });
    assert.equal(resp.ok, true);
    assert.equal(resp.status, 200);
    assert.equal(resp.text(), "ok-body");
  } finally {
    server.close();
  }
});

test("ssrfSafeFetch: non-2xx status reported with ok=false and json() parses", async () => {
  const server = http.createServer((req, res) => {
    res.statusCode = 404;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: "nope" }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    const resp = await ssrfSafeFetch(`http://127.0.0.1:${port}/x`, { allowPrivate: true });
    assert.equal(resp.ok, false);
    assert.equal(resp.status, 404);
    assert.deepEqual(resp.json(), { error: "nope" });
  } finally {
    server.close();
  }
});

test("ssrfSafeFetch: POST sends body and receives echo", async () => {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.statusCode = 200;
      res.end("got:" + Buffer.concat(chunks).toString("utf8"));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    const resp = await ssrfSafeFetch(`http://127.0.0.1:${port}/p`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "payload",
      allowPrivate: true,
    });
    assert.equal(resp.text(), "got:payload");
  } finally {
    server.close();
  }
});

test("ssrfSafeFetch: body larger than 1 MiB cap is truncated, status still settles", async () => {
  const big = Buffer.alloc(3 * 1024 * 1024, 0x61); // 3 MiB of 'a'
  const server = http.createServer((req, res) => {
    res.statusCode = 200;
    res.end(big);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    const resp = await ssrfSafeFetch(`http://127.0.0.1:${port}/big`, { allowPrivate: true });
    assert.equal(resp.status, 200);
    // cap stops buffering at 1 MiB; text is bounded well under the 3 MiB sent
    assert.ok(resp.text().length <= 1024 * 1024, `expected <=1MiB, got ${resp.text().length}`);
  } finally {
    server.close();
  }
});

test("ssrfSafeFetch: timeout rejects", async () => {
  const server = http.createServer(() => {
    /* never responds */
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    await assert.rejects(
      ssrfSafeFetch(`http://127.0.0.1:${port}/slow`, { allowPrivate: true, timeoutMs: 100 }),
      (e) => {
        assert.match(String(e.message), /timeout/);
        return true;
      },
    );
  } finally {
    server.close();
  }
});

test("ssrfSafeFetch: connection error rejects (no server listening)", async () => {
  // pick a port unlikely to be open on loopback
  await assert.rejects(
    ssrfSafeFetch("http://127.0.0.1:1/nope", { allowPrivate: true, timeoutMs: 500 }),
  );
});

test("ssrfSafeFetch: guardedLookup blocks a hostname that resolves to loopback (rebind)", async () => {
  // localhost resolves to 127.0.0.1; with allowPrivate=false and http rejected first,
  // use https so we pass protocol check then hit connect-time guard. localhost is not an
  // IP literal, so the guard fires in the lookup callback.
  await assert.rejects(
    ssrfSafeFetch("https://localhost/x", { timeoutMs: 1000 }),
    (e) => {
      assert.match(String(e.message), /non-public address/);
      return true;
    },
  );
});
