import assert from "node:assert/strict";
import { test } from "node:test";
import { ActivityTracker } from "../src/routing/activity.ts";

test("tracks a request through failover to completion, then forgets it", () => {
  let now = 1000;
  const tracker = new ActivityTracker(() => now);
  const handle = tracker.start("opus", "abc12345");
  handle.attempt("claude");
  handle.failed("claude");
  handle.attempt("copilot");
  handle.streaming();

  const [live] = tracker.snapshot();
  assert.equal(live?.session, "abc12345");
  assert.equal(live?.provider, "copilot");
  assert.deepEqual(live?.failedOver, ["claude"]);
  assert.equal(live?.state, "streaming");

  handle.finish("done");
  assert.equal(tracker.snapshot()[0]?.state, "done");
  now += 10_000;
  assert.equal(tracker.snapshot().length, 0);
  assert.deepEqual(tracker.activeProviders(30_000), ["claude", "copilot"]);
  now += 21_000;
  assert.deepEqual(tracker.activeProviders(30_000), []);
});
