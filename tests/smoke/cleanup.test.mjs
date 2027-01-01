import assert from "node:assert/strict";
import test from "node:test";
import { cleanup, cleanupPlan } from "./cleanup.mjs";

const manifest = {
  account_id: "account", installation_id: "abcd1234",
  worker_name: "talorys-abcd1234-agent", pages_project_name: "talorys-abcd1234-web",
  files: { bucket_name: "talorys-abcd1234-files", provisioned: true },
  steps: ["worker", "pages", "r2-bucket"],
};

for (let count = 0; count <= 3; count++) {
  test(`cleanup after ${count} confirmed provisioning steps`, () => {
    const plan = cleanupPlan({ ...manifest, steps: manifest.steps.slice(0, count) }, "account");
    const removed = [], instructions = [];
    assert.equal(cleanup(plan, args => removed.push(args.at(-1)), line => instructions.push(line)), count === 3);
    assert.deepEqual(removed.sort(), [manifest.worker_name, manifest.pages_project_name, manifest.files.bucket_name].slice(0, count).sort());
    assert.equal(instructions.length, 3 - count);
  });
}

test("cleanup rejects mismatched identities and reports failed removals", () => {
  assert.throws(() => cleanupPlan(manifest, "other"));
  assert.throws(() => cleanupPlan({ ...manifest, worker_name: "other" }, "account"));
  const messages = [];
  assert.equal(cleanup(cleanupPlan(manifest, "account"), args => args[0] !== "pages", line => messages.push(line)), false);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /talorys-abcd1234-web/);
});
