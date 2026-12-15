// ContactController — the public, unauthenticated endpoint behind the site's contact form.
// Runs on `node --test` against dist/ with the model mocked (no DB). It is reachable by anyone on the
// internet, so the cases that matter are the boundary ones: what is rejected, what is silently dropped,
// and that nothing unbounded or un-coerced reaches the insert.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ContactController } from "../dist/contact.controller.js";

function harness() {
  const rows = [];
  const model = { create: async (row) => { rows.push(row); return row; } };
  return { ctl: new ContactController(model), rows };
}

const VALID = { name: "Jane Doe", email: "jane@example.com", company: "Acme", agents: "", message: "Self-hosting on Kubernetes", website: "" };

test("stores a valid message and answers ok", async () => {
  const { ctl, rows } = harness();
  assert.deepEqual(await ctl.submit(VALID), { ok: true });
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.name, "Jane Doe");
  assert.equal(row.email, "jane@example.com");
  assert.equal(row.company, "Acme");
  assert.equal(row.message, "Self-hosting on Kubernetes");
  assert.equal(row.source, "marketing-contact");
  assert.match(row.id, /^[0-9a-f-]{36}$/);
  assert.ok(row.createdAt instanceof Date);
});

test("a missing name is a 400 that says what to fix", async () => {
  const { ctl, rows } = harness();
  await assert.rejects(() => ctl.submit({ ...VALID, name: "   " }), (e) => {
    assert.equal(e.getStatus(), 400);
    assert.equal(e.message, "Your name is required.");
    return true;
  });
  assert.equal(rows.length, 0);
});

test("a malformed email is a 400 — worded for anyone, not as a sales lead form", async () => {
  for (const email of ["", "jane", "jane@localhost", "jane@@example.com", "jane @example.com", undefined, null]) {
    const { ctl, rows } = harness();
    await assert.rejects(() => ctl.submit({ ...VALID, email }), (e) => {
      assert.equal(e.getStatus(), 400);
      assert.equal(e.message, "A valid email address is required.");
      assert.doesNotMatch(e.message, /work email/i); // the project has no sales funnel to qualify for
      return true;
    }, `email=${JSON.stringify(email)}`);
    assert.equal(rows.length, 0, "nothing is stored for a rejected submission");
  }
});

test("honeypot: a filled hidden field is accepted silently and dropped", async () => {
  const { ctl, rows } = harness();
  // Even an otherwise-invalid body gets ok — a bot must not learn the field was the tell.
  assert.deepEqual(await ctl.submit({ website: "http://spam.example", name: "", email: "nope" }), { ok: true });
  assert.equal(rows.length, 0);
});

test("every field is trimmed and length-capped before it is stored", async () => {
  const { ctl, rows } = harness();
  await ctl.submit({
    name: `  ${"n".repeat(500)}  `,
    email: "jane@example.com",
    company: "c".repeat(500),
    agents: "a".repeat(500),
    message: "m".repeat(10_000),
  });
  const row = rows[0];
  assert.equal(row.name.length, 200);
  assert.equal(row.company.length, 200);
  assert.equal(row.agents.length, 40);
  assert.equal(row.message.length, 4000);
});

test("optional fields may be absent, and non-string input is coerced rather than trusted", async () => {
  const { ctl, rows } = harness();
  await ctl.submit({ name: "Jane", email: "jane@example.com" });
  assert.deepEqual([rows[0].company, rows[0].agents, rows[0].message], ["", "", ""]);

  await ctl.submit({ name: "Jane", email: "jane@example.com", message: { $ne: null }, company: 42 });
  assert.equal(typeof rows[1].message, "string");
  assert.equal(rows[1].company, "42");
});

test("an empty or missing body is rejected, not a crash", async () => {
  for (const body of [undefined, null, {}]) {
    const { ctl } = harness();
    await assert.rejects(() => ctl.submit(body), (e) => e.getStatus() === 400);
  }
});
