import { test } from "node:test";
import assert from "node:assert/strict";
import { RunningRegistry, memoryRunningStore } from "../src/app/running.ts";

test("a turn is listed while it runs, in every process, and not after", () => {
  const store = memoryRunningStore();
  const tg = new RunningRegistry({ store, channel: "telegram", pid: 11, alive: () => true });
  const ui = new RunningRegistry({ store, channel: "browser", pid: 22, alive: () => true });
  tg.begin("t1");
  assert.deepEqual(ui.list().map((r) => r.channel), ["telegram"]);
  tg.end();
  assert.deepEqual(ui.list(), []);
});

test("a row left by a crashed process is ignored", () => {
  const store = memoryRunningStore();
  new RunningRegistry({ store, channel: "telegram", pid: 11, alive: () => true }).begin();
  const ui = new RunningRegistry({ store, channel: "browser", pid: 22, alive: (pid) => pid !== 11 });
  assert.deepEqual(ui.list(), []);
});
