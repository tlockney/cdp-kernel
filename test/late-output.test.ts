// Output the target sends when nothing is running (a timer, a device
// listener) is shown under the last cell that wasn't silent, not under
// whatever message came last (tlockney/ganymede#1266).
import { test } from "node:test";
import assert from "node:assert/strict";
import { KernelCore } from "../src/kernel-core.ts";
import type { KernelTarget, TargetEvents } from "../src/target-api.ts";
import { FakeChannels } from "./fake-channels.ts";

const OUTPUT = ["display_data", "update_display_data", "execute_result", "error", "clear_output"];

/** A kernel on a target that does nothing but what the test has it do. */
async function start() {
  const channels = new FakeChannels();
  let events!: TargetEvents;
  const hooks = {
    flush: () => {},
    dispatch: async (_data: unknown): Promise<void> => {},
  };
  const target = {
    runtime: "node",
    versions: { runtime: "0", engine: "0" },
    transform: (code: string) => code,
    evaluate: async () => ({ result: { type: "undefined" } }),
    dispatchComm: async (_type: string, content: { data: unknown }) => (await hooks.dispatch(content.data), { handled: true }),
    flush: async () => hooks.flush(),
    interrupt: async () => {},
    kill: () => {},
  } as unknown as KernelTarget;
  const core = new KernelCore({
    runtime: "test",
    version: "0",
    channels,
    launchTarget: async (e) => ((events = e), target),
    log: () => {},
    exit: () => {},
  });
  void core.run();

  const idle = async (id: string) => {
    while (!channels.published.some((m) => m.parentHeader.msg_id === id && m.content.execution_state === "idle")) {
      await new Promise((r) => setTimeout(r, 1));
    }
    return id;
  };
  const execute = (silent = false) => idle(channels.push("shell", "execute_request", { code: "1", silent }));
  const comm = () => idle(channels.push("shell", "comm_msg", { comm_id: "c", data: {} }));
  /** The parent msg_id of the last message of this type. */
  const parentOf = (type: string) => channels.published.findLast((m) => m.header.msg_type === type)?.parentHeader.msg_id;
  const send = (msg_type: string) =>
    events.message({ kind: "iopub", msg_type, content: {}, metadata: {}, buffers: [], barrier: 0 });
  /** The parent of a line printed now. */
  const print = () => (events.stream("stdout", "late\n"), parentOf("stream"));
  const exit = () => events.exit(137);
  return { channels, hooks, idle, execute, comm, send, parentOf, print, exit, stop: () => core.stopping() };
}

test("late output after a comm message goes to the last visible cell", async () => {
  const { execute, comm, print, stop } = await start();
  try {
    const cell = await execute();
    await comm();
    assert.equal(print(), cell);
  } finally {
    stop();
  }
});

test("late output after a silent cell goes to the last visible cell", async () => {
  const { execute, print, stop } = await start();
  try {
    const cell = await execute();
    await execute(true);
    assert.equal(print(), cell);
  } finally {
    stop();
  }
});

test("the note that an idle runtime exited goes to the last visible cell", async () => {
  const { execute, comm, exit, parentOf, stop } = await start();
  try {
    const cell = await execute();
    await comm();
    exit();
    assert.equal(parentOf("stream"), cell);
  } finally {
    stop();
  }
});

test("late display, result, error and clear_output messages go to the last visible cell; comm messages don't", async () => {
  const { execute, comm, send, parentOf, stop } = await start();
  try {
    const cell = await execute();
    const last = await comm();
    for (const type of OUTPUT) {
      send(type);
      assert.equal(parentOf(type), cell, type);
    }
    send("comm_msg");
    assert.equal(parentOf("comm_msg"), last);
  } finally {
    stop();
  }
});

test("a comm handler's and a silent cell's own output keeps their message, up to the flush after them", async () => {
  const { hooks, execute, comm, print, stop } = await start();
  try {
    await execute();
    const seen: unknown[] = [];
    hooks.dispatch = async () => void seen.push(print());
    hooks.flush = () => void seen.push(print());
    const message = await comm();
    assert.deepEqual(seen.splice(0), [message, message]);
    const silent = await execute(true);
    assert.deepEqual(seen, [silent]);
  } finally {
    stop();
  }
});

test("output while one of two overlapping comm handlers still runs is not late", async () => {
  const { channels, hooks, idle, execute, print, stop } = await start();
  try {
    await execute();
    const open: (() => void)[] = [];
    hooks.dispatch = () => new Promise<void>((resolve) => open.push(resolve));
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const create = channels.push("control", "create_subshell_request");
      const subshell_id = (await channels.replyOf("create_subshell_reply", create)).content.subshell_id;
      ids.push(channels.push("shell", "comm_msg", { comm_id: "c", data: {} }, { subshell_id }));
      while (open.length <= i) await new Promise((r) => setTimeout(r, 1));
    }
    open[0]();
    await idle(ids[0]);
    assert.equal(print(), ids[1]);
    open[1]();
    await idle(ids[1]);
  } finally {
    stop();
  }
});

test("a comm handler that fails leaves later output late", async () => {
  const { channels, hooks, execute, print, stop } = await start();
  try {
    const cell = await execute();
    hooks.dispatch = async () => {
      throw new Error("boom");
    };
    channels.push("shell", "comm_msg", { comm_id: "c", data: {} });
    while (!channels.published.some((m) => m.header.msg_type === "status" && m.parentHeader.msg_id !== cell && m.content.execution_state === "idle")) {
      await new Promise((r) => setTimeout(r, 1));
    }
    assert.equal(print(), cell);
  } finally {
    stop();
  }
});

test("with only silent cells run, late output goes to the last message as before", async () => {
  const { execute, comm, print, stop } = await start();
  try {
    const silent = await execute(true);
    assert.equal(print(), silent);
    const message = await comm();
    assert.equal(print(), message);
  } finally {
    stop();
  }
});

test("late output goes to the second visible cell once it has run", async () => {
  const { execute, comm, print, stop } = await start();
  try {
    await execute();
    const second = await execute();
    await comm();
    assert.equal(print(), second);
  } finally {
    stop();
  }
});
