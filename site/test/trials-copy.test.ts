import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error plain script without types
import { drifted } from "../scripts/sync-trials.mjs";

test("the browser's trial code is an exact copy of the agent's", () => {
  assert.deepEqual(drifted(), [], "run: node scripts/sync-trials.mjs");
});
