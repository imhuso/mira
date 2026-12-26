import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, test } from "vitest";
import { ModelWorker } from "../src/worker-client.ts";

interface FakeWorker {
  readonly child: ChildProcess;
  readonly received: { readonly id: number; readonly text: string }[];
  readonly reply: (id: number, spans: { start: number; end: number; label: string; score: number }[]) => void;
  readonly killed: () => boolean;
}

function makeFakeWorker(): FakeWorker {
  const child = new EventEmitter() as ChildProcess & EventEmitter;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let isKilled = false;
  const received: { id: number; text: string }[] = [];
  let buf = "";

  stdin.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.trim()) {
        received.push(JSON.parse(line) as { id: number; text: string });
      }
    }
  });

  Object.assign(child, {
    stdin,
    stdout,
    kill: () => {
      isKilled = true;
      child.emit("exit", 0, "SIGTERM");
      return true;
    },
  });

  return {
    child,
    received,
    reply: (id, spans) => {
      stdout.write(`${JSON.stringify({ id, spans })}\n`);
    },
    killed: () => isKilled,
  };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

describe("ModelWorker client-side queue, abort, chunking and timeout", () => {
  test("drops aborted queued requests before they ever reach worker stdin", async () => {
    const fake = makeFakeWorker();
    const worker = new ModelWorker("/unused", { spawnWorker: () => fake.child });

    const p1 = worker.find("first text");
    const ac2 = new AbortController();
    const p2 = worker.find("second aborted text", ac2.signal);
    const p3 = worker.find("third text");

    await flush();
    // Only the first item should be in-flight on worker stdin.
    expect(fake.received.map((r) => r.text)).toEqual(["first text"]);

    // Abort the second item while it is still queued.
    ac2.abort();
    await expect(p2).rejects.toThrow("aborted");

    // Finish the first item; worker should skip the aborted second item and receive the third.
    fake.reply(fake.received[0]!.id, []);
    await expect(p1).resolves.toEqual([]);
    await flush();

    expect(fake.received.map((r) => r.text)).toEqual(["first text", "third text"]);
    fake.reply(fake.received[1]!.id, []);
    await expect(p3).resolves.toEqual([]);

    worker.stop();
  });

  test("splits long texts into pieces, interleaves concurrent short requests, and stops on abort", async () => {
    const fake = makeFakeWorker();
    const worker = new ModelWorker("/unused", { spawnWorker: () => fake.child });

    const longText = `${"a".repeat(4_100)}\n${"b".repeat(4_100)}`;
    const acLong = new AbortController();
    const pLong = worker.find(longText, acLong.signal);
    const pShort = worker.find("今天不发了。");

    await flush();
    expect(fake.received).toHaveLength(1);
    expect(fake.received[0]!.text.length).toBeLessThanOrEqual(4_000);

    // Complete piece 1 of longText; the short prompt should be dispatched BEFORE piece 2 of longText.
    fake.reply(fake.received[0]!.id, []);
    await flush();

    expect(fake.received).toHaveLength(2);
    expect(fake.received[1]!.text).toBe("今天不发了。");

    // Abort longText before piece 2 runs.
    acLong.abort();
    await expect(pLong).rejects.toThrow("aborted");

    // Finish the short prompt; no further pieces of longText should ever be sent.
    fake.reply(fake.received[1]!.id, []);
    await expect(pShort).resolves.toEqual([]);
    await flush();
    expect(fake.received).toHaveLength(2);

    worker.stop();
  });

  test("timeout rejects only the in-flight piece and drains queued items on a fresh worker", async () => {
    const workers: FakeWorker[] = [];
    const worker = new ModelWorker("/unused", {
      loadTimeoutMs: 50,
      replyTimeoutMs: 50,
      spawnWorker: () => {
        const fake = makeFakeWorker();
        workers.push(fake);
        return fake.child;
      },
    });

    const p1 = worker.find("hung");
    const p2 = worker.find("queued-behind-hung");

    await expect(p1).rejects.toThrow("model did not answer in time");
    expect(workers).toHaveLength(2);
    expect(workers[0]!.killed()).toBe(true);

    // Queued item was automatically dispatched to the replacement worker and succeeds.
    await flush();
    expect(workers[1]!.received.map((r) => r.text)).toEqual(["queued-behind-hung"]);
    workers[1]!.reply(workers[1]!.received[0]!.id, [
      { start: 0, end: 6, label: "private_person", score: 0.95 },
    ]);
    await expect(p2).resolves.toEqual([
      { start: 0, end: 6, label: "private_person", score: 0.95 },
    ]);

    worker.stop();
  });

  test("worker crash rejects only the in-flight piece and drains queued items on a fresh worker", async () => {
    const workers: FakeWorker[] = [];
    const worker = new ModelWorker("/unused", {
      spawnWorker: () => {
        const fake = makeFakeWorker();
        workers.push(fake);
        return fake.child;
      },
    });

    const p1 = worker.find("triggers-crash");
    const p2 = worker.find("survivor");

    await flush();
    expect(workers).toHaveLength(1);
    workers[0]!.child.emit("exit", 139, "SIGSEGV");

    await expect(p1).rejects.toThrow("model process ended");
    await flush();
    expect(workers).toHaveLength(2);
    expect(workers[1]!.received.map((r) => r.text)).toEqual(["survivor"]);
    workers[1]!.reply(workers[1]!.received[0]!.id, []);
    await expect(p2).resolves.toEqual([]);

    worker.stop();
  });

  test("persistent spawn failures drain the queue one item at a time without looping", async () => {
    let syncAttempts = 0;
    const syncFailWorker = new ModelWorker("/unused", {
      spawnWorker: () => {
        syncAttempts += 1;
        throw new Error(`spawn boom ${syncAttempts}`);
      },
    });

    const s1 = syncFailWorker.find("a");
    const s2 = syncFailWorker.find("b");
    const s3 = syncFailWorker.find("c");
    await expect(s1).rejects.toThrow("spawn boom 1");
    await expect(s2).rejects.toThrow("spawn boom 2");
    await expect(s3).rejects.toThrow("spawn boom 3");
    expect(syncAttempts).toBe(3);

    // Async immediate-exit spawn failures also drain one item per spawn without looping.
    let asyncAttempts = 0;
    const asyncFailWorker = new ModelWorker("/unused", {
      spawnWorker: () => {
        asyncAttempts += 1;
        const fake = makeFakeWorker();
        queueMicrotask(() => fake.child.emit("error", new Error("ENOENT")));
        return fake.child;
      },
    });

    const a1 = asyncFailWorker.find("x");
    const a2 = asyncFailWorker.find("y");
    await expect(a1).rejects.toThrow("model process ended");
    await expect(a2).rejects.toThrow("model process ended");
    expect(asyncAttempts).toBe(2);

    syncFailWorker.stop();
    asyncFailWorker.stop();
  });
});
