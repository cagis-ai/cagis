// The Enterprise-only connectors (Anthropic Compliance / Enterprise Analytics) need the ORG's Claude plan
// to be Enterprise. CAGIS has one edition, so the rejection must name the Claude plan and where to set it
// — never read as a CAGIS tier to buy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { ConnectorsService } = require("../dist/connectors/connectors.service.js");

function service(plan) {
  const orgs = { findByPk: async () => ({ id: "o1", plan }) };
  const fail = () => { throw new Error("must not be reached for a rejected connector"); };
  const model = { create: fail, findAll: fail, findOne: fail };
  return new ConnectorsService(model, model, model, model, model, model, orgs, model);
}

test("an Enterprise-only connector on a Claude Team org is rejected with where to set the Claude plan", async () => {
  await assert.rejects(service("team").create("o1", { type: "compliance_anthropic", apiKey: "k" }), (e) => {
    assert.equal(e.getStatus?.(), 400);
    assert.match(e.message, /Claude Enterprise/);
    assert.match(e.message, /People → Claude plan/);
    assert.doesNotMatch(e.message, /tenant plan/i); // reads like a CAGIS tier
    return true;
  });
});
