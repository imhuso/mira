import { afterEach, describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { ModelFile } from "../src/files.ts";
import { parseReply, pieces } from "../src/filter-process.ts";
import { ModelInstall, PrivacyModelManager } from "../src/model-service.ts";
import { toFindings } from "../src/spans.ts";

function found(text: string, value: string, label = "private_person", score = 0.95): string[] {
  const start = text.indexOf(value);
  return toFindings(text, [{ start, end: start + value.length, label, score }], 0.8).map((f) =>
    text.slice(f.start, f.end),
  );
}

describe("model findings", () => {
  test("keeps names and addresses, without titles and edge punctuation", () => {
    expect(found("请联系张伟先生确认", "张伟先生")).toEqual(["张伟"]);
    expect(found("From John Smith, hi", " John Smith,")).toEqual(["John Smith"]);
    expect(found("Ludwig van Beethoven", "Ludwig van Beethoven")).toEqual(["Ludwig van Beethoven"]);
    expect(found("住在杭州市西湖区文三路 478 号", "杭州市西湖区文三路 478 号", "private_address")).toEqual([
      "杭州市西湖区文三路 478 号",
    ]);
  });

  test("drops what the model mistakes in code and prompts", () => {
    expect(found("You are Claude Code", "Claude Code")).toEqual([]);
    expect(found("call getUserName now", "getUserName")).toEqual([]);
    expect(found("the API returns", "API")).toEqual([]);
    expect(found("Johnson", "John")).toEqual([]);
    expect(found("see /Users/alice/src", "alice")).toEqual([]);
    expect(found("in packages/app/src", "packages/app/src", "private_address")).toEqual([]);
    expect(found("张伟", "张伟", "private_person", 0.7)).toEqual([]);
    expect(found("明天见", "明天", "private_date")).toEqual([]);
  });
});

const dirs: string[] = [];
const servers: http.Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function setup(localContent: string | undefined, served: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "privacy-model-"));
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests++;
    res.end(served);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  dirs.push(root);
  const local = path.join(root, "local");
  fs.mkdirSync(local);
  if (localContent !== undefined) fs.writeFileSync(path.join(local, "model.bin"), localContent);
  const file: ModelFile = {
    name: "model.bin",
    size: 5,
    sha256: createHash("sha256").update("right").digest("hex"),
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
  };
  const settled = Promise.withResolvers<void>();
  const install = new ModelInstall({
    id: "astrlink-guard",
    name: "Guard",
    minScore: 0.8,
    dir: path.join(root, "model"),
    files: [file],
    localDirs: [local],
    runner: { find: async () => [], stop: () => {} },
    onChange: () => {
      if (["ready", "failed"].includes(install.status().state)) settled.resolve();
    },
  });
  const other = new ModelInstall({
    id: "privacy-filter",
    name: "Filter",
    minScore: 0.5,
    dir: path.join(root, "other"),
    files: [{ ...file, url: "http://127.0.0.1:1/" }],
    localDirs: [],
    runner: { find: async () => [], stop: () => {} },
    onChange: () => {},
  });
  const manager = new PrivacyModelManager(true, [install, other]);
  return {
    manager,
    installed: path.join(root, "model", "model.bin"),
    requests: () => requests,
    install: async () => {
      manager.configure(true, "astrlink-guard");
      await settled.promise;
    },
  };
}

describe("model install", () => {
  test("copies a matching local file without downloading", async () => {
    const t = await setup("right", "right");
    expect(t.manager.status().models[0]).toMatchObject({ localCopy: true, totalBytes: 0 });
    await t.install();
    expect(t.requests()).toBe(0);
    expect(fs.readFileSync(t.installed, "utf8")).toBe("right");
    expect(t.manager.detector).toBeDefined();
  });

  test("downloads when the local file differs", async () => {
    const t = await setup("wrong", "right");
    await t.install();
    expect(t.requests()).toBe(1);
    expect(fs.readFileSync(t.installed, "utf8")).toBe("right");
  });

  test("never installs a download with the wrong hash", async () => {
    const t = await setup(undefined, "wrong");
    await t.install();
    expect(t.manager.status().models[0]!.state).toBe("failed");
    expect(t.manager.detector).toBeUndefined();
    expect(fs.existsSync(t.installed)).toBe(false);
  });

  test("remove turns it off and deletes the files", async () => {
    const t = await setup("right", "right");
    await t.install();
    await t.manager.remove();
    expect(t.manager.status()).toMatchObject({ enabled: false, models: [{ state: "missing" }, {}] });
    expect(fs.existsSync(t.installed)).toBe(false);
  });

  test("the installed model keeps working while another one is not ready", async () => {
    const t = await setup("right", "right");
    await t.install();
    const first = t.manager.detector;
    t.manager.configure(true, "privacy-filter");
    expect(t.manager.status().selected).toBe("privacy-filter");
    expect(t.manager.detector).toBe(first);
    t.manager.configure(false, "privacy-filter");
    expect(t.manager.detector).toBeUndefined();
    // The aborted install still writes to its folder until it has wound down.
    await expect.poll(() => t.manager.status().models[1]!.state).not.toBe("installing");
    t.manager.dispose();
  });
});

describe("results kept across restarts", () => {
  function start(root: string, sha256 = "a") {
    const read: string[] = [];
    const install = new ModelInstall({
      id: "astrlink-guard",
      name: "Guard",
      minScore: 0.8,
      dir: root,
      files: [{ name: "model.bin", size: 5, sha256, url: "" }],
      localDirs: [],
      runner: {
        find: async (text) => {
          read.push(text);
          const start = text.indexOf("张伟");
          return start < 0 ? [] : [{ start, end: start + 2, label: "private_person", score: 0.9 }];
        },
        stop: () => {},
      },
      onChange: () => {},
    });
    const detect = (text: string) => install.model.detect({ text, kinds: new Set(["PERSON"]) });
    return { install, read, detect };
  }

  function makeRoot(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "privacy-model-"));
    dirs.push(root);
    return root;
  }

  test("does not read the same text again, and never stores it", async () => {
    const root = makeRoot();
    const first = start(root);
    const found = await first.detect("请联系张伟确认");
    expect(found).toHaveLength(1);
    expect(await first.detect("没有姓名")).toEqual([]);
    first.install.dispose();
    expect(fs.readFileSync(path.join(root, "results.json"), "utf8")).not.toContain("张伟");

    const second = start(root);
    expect(await second.detect("请联系张伟确认")).toEqual(found);
    expect(await second.detect("没有姓名")).toEqual([]);
    expect(second.read).toEqual([]);
    second.install.dispose();
  });

  test("reads again with other model files or a damaged file", async () => {
    const root = makeRoot();
    const first = start(root);
    await first.detect("请联系张伟确认");
    first.install.dispose();

    const other = start(root, "b");
    expect(await other.detect("请联系张伟确认")).toHaveLength(1);
    expect(other.read).toHaveLength(1);
    other.install.dispose();

    fs.writeFileSync(path.join(root, "results.json"), "[[");
    const damaged = start(root);
    expect(await damaged.detect("请联系张伟确认")).toHaveLength(1);
    expect(damaged.read).toHaveLength(1);
    damaged.install.dispose();
  });
});

describe("privacy filter replies", () => {
  test("waits for a whole reply and turns byte offsets into characters", () => {
    const text = Buffer.from("联系😀张伟");
    const label = Buffer.from("private_person");
    const reply = Buffer.alloc(21 + label.length);
    reply.writeUInt32LE(1, 4);
    reply.writeInt32LE(10, 8);
    reply.writeInt32LE(16, 12);
    reply.writeFloatLE(0.75, 16);
    reply.writeUInt8(label.length, 20);
    label.copy(reply, 21);
    expect(parseReply(reply.subarray(0, 25), text)).toBeUndefined();
    expect(parseReply(reply, text)).toEqual({
      size: reply.length,
      spans: [{ start: 4, end: 6, score: 0.75, label: "private_person" }],
    });
  });

  test("cuts long text into overlapping pieces without splitting a character", () => {
    const text = "😀".repeat(5000);
    const cut = pieces(text);
    expect(cut[0]!.start).toBe(0);
    expect(cut.at(-1)!.end).toBe(text.length);
    for (const [i, p] of cut.entries()) {
      expect(p.start % 2).toBe(0);
      expect(p.end % 2).toBe(0);
      if (i > 0) expect(p.start).toBeLessThan(cut[i - 1]!.end);
    }
  });
});
