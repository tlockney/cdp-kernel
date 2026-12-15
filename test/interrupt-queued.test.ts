// interrupt_request aborts the execute_requests queued on the main shell
// when no cell is running to fail and trigger stop_on_error (#578).
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { KernelCore } from "../src/kernel-core.ts";
import { Interrupted } from "../src/target.ts";
import type { KernelTarget } from "../src/target-api.ts";
import { FakeChannels } from "./fake-channels.ts";

/** A target whose "block" cell and comm handler wait until interrupted or released. */
function harness() {
  const ran: string[] = [];
  const interrupts: number[] = [];
  let held: { resolve: () => void; reject: (e: Error) => void } | null = null;
  const hold = () => new Promise<void>((resolve, reject) => (held = { resolve, reject }));
  const target = {
    runtime: "node",
    versions: { runtime: "0", engine: "0" },
    transform: (code: string) => code,
    evaluate: async (code: string) => {
      ran.push(code);
      if (code.startsWith("block")) await hold();
      return { result: { type: "undefined" } };
    },
    releaseResults: async () => {},
    dispatchComm: async () => (await hold(), { handled: true }),
    flush: async () => {},
    interrupt: async () => {
      interrupts.push(1);
      held?.reject(new Interrupted("Execution interrupted"));
    },
    kill: () => {},
  } as unknown as KernelTarget;
  const channels = new FakeChannels();
  const core = new KernelCore({
    runtime: "test",
    version: "0",
    channels,
    launchTarget: async () => target,
    log: () => {},
    exit: () => {},
  });
  void core.run();
  const executes = () => channels.published.filter((m) => m.header.msg_type === "execute_input").length;
  const waitFor = async (what: () => boolean) => {
    while (!what()) await sleep(5);
  };
  return {
    channels,
    ran,
    interrupts,
    executes,
    waitFor,
    release: () => held?.resolve(),
    stop: () => (core.stopping(), target.kill()),
  };
}

const execute = (h: ReturnType<typeof harness>, code: string, header: Record<string, unknown> = {}) =>
  h.channels.push("shell", "execute_request", { code, silent: false, stop_on_error: true }, header);
const status = async (h: ReturnType<typeof harness>, id: string) => (await h.channels.replyOf("execute_reply", id)).content.status;

test("an interrupt while idle with nothing queued is a no-op", async () => {
  const h = harness();
  try {
    const id = h.channels.push("control", "interrupt_request");
    assert.equal((await h.channels.replyOf("interrupt_reply", id)).content.status, "ok");
    assert.equal(h.interrupts.length, 0);
    // The next cell runs.
    assert.equal(await status(h, execute(h, "1")), "ok");
  } finally {
    h.stop();
  }
});

for (const channel of ["control", "shell"] as const) {
  test(`an interrupt on ${channel} during a comm handler ${channel === "control" ? "aborts the queued cell, which never runs" : "waits its turn and leaves the cell queued behind it"}`, async () => {
    const h = harness();
    try {
      h.channels.push("shell", "comm_msg", { comm_id: "c", data: {} });
      await h.waitFor(() => h.channels.published.some((m) => m.header.msg_type === "status" && m.content.execution_state === "busy"));
      await sleep(20);
      const queued = execute(h, "queued()");
      await sleep(20);
      const id = h.channels.push(channel, "interrupt_request");
      if (channel === "shell") {
        // Handled in order, behind the comm handler: nothing before it to abort.
        h.release();
        assert.equal((await h.channels.replyOf("interrupt_reply", id)).content.status, "ok");
        assert.equal(await status(h, queued), "ok");
        return;
      }
      assert.equal((await h.channels.replyOf("interrupt_reply", id)).content.status, "ok");
      assert.equal(h.interrupts.length, 1, "the comm handler is interrupted too");
      assert.equal(await status(h, queued), "aborted");
      assert.equal(h.executes(), 0, "no execute_input");
      assert.deepEqual(h.ran, []);
    } finally {
      h.stop();
    }
  });
}

test("only execute_requests are aborted; other queued messages still run", async () => {
  const h = harness();
  try {
    h.channels.push("shell", "comm_msg", { comm_id: "c", data: {} });
    await sleep(40);
    const cell = execute(h, "queued()");
    const info = h.channels.push("shell", "kernel_info_request");
    await sleep(20);
    h.channels.push("control", "interrupt_request");
    assert.equal(await status(h, cell), "aborted");
    assert.equal((await h.channels.replyOf("kernel_info_reply", info)).content.status, "ok");
  } finally {
    h.stop();
  }
});

test("an interrupt during a cell is unchanged: it is interrupted and the queued cell aborted", async () => {
  const h = harness();
  try {
    const first = execute(h, "block");
    await h.waitFor(() => h.ran.length === 1);
    const second = execute(h, "second()");
    await sleep(20);
    h.channels.push("control", "interrupt_request");
    const reply = await h.channels.replyOf("execute_reply", first);
    assert.equal(reply.content.status, "error");
    assert.equal(reply.content.ename, "Interrupted");
    assert.equal(await status(h, second), "aborted");
    assert.equal(h.ran.length, 1);
  } finally {
    h.stop();
  }
});

test("an execute_request that arrives after the interrupt runs", async () => {
  const h = harness();
  try {
    h.channels.push("shell", "comm_msg", { comm_id: "c", data: {} });
    await sleep(40);
    const id = h.channels.push("control", "interrupt_request");
    await h.channels.replyOf("interrupt_reply", id);
    assert.equal(await status(h, execute(h, "after()")), "ok");
    assert.equal(h.ran.length, 1);
    assert.ok(h.ran[0].startsWith("after()"));
  } finally {
    h.stop();
  }
});

test("a cell sent on a subshell waits on the main queue and is aborted; a subshell's other messages still run", async () => {
  const h = harness();
  try {
    const created = h.channels.push("control", "create_subshell_request");
    const subshell = (await h.channels.replyOf("create_subshell_reply", created)).content.subshell_id as string;
    h.channels.push("shell", "comm_msg", { comm_id: "c", data: {} });
    await sleep(40);
    const cell = execute(h, "sub()", { subshell_id: subshell });
    const info = h.channels.push("shell", "kernel_info_request", {}, { subshell_id: subshell });
    await sleep(20);
    h.channels.push("control", "interrupt_request");
    assert.equal(await status(h, cell), "aborted");
    assert.equal((await h.channels.replyOf("kernel_info_reply", info)).content.status, "ok");
    assert.deepEqual(h.ran, []);
  } finally {
    h.stop();
  }
});
