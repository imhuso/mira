import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { installProcessGuard, PROCESS_GUARD_CORE_PID_ENV } from "../src/process-guard.ts";

describe.runIf(process.platform === "darwin")("process guard", () => {
  // Every pattern contains this tag, so a broken guard could only reach these processes.
  const tag = `miraguard${process.pid}x`;
  const env: NodeJS.ProcessEnv = { ...process.env, MIRA_SESSION_ID: "s1" };
  const started: ChildProcess[] = [];
  let home = "";

  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "mira-guard-"));
    installProcessGuard(home, env);
  });
  afterEach(() => {
    for (const child of started.splice(0)) child.kill("SIGKILL");
  });
  afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

  async function start(session: string | undefined, name: string): Promise<ChildProcess> {
    const childEnv = { ...env };
    delete childEnv.MIRA_SESSION_ID;
    if (session) childEnv.MIRA_SESSION_ID = session;
    const child = spawn(
      process.execPath,
      ["-e", "console.log('up');process.stdin.on('data',()=>console.log('pong'))", `${tag}-${name}`],
      { env: childEnv, detached: true, stdio: ["pipe", "pipe", "ignore"] },
    );
    started.push(child);
    await once(child.stdout!, "data");
    return child;
  }
  const run = (command: string, extra: NodeJS.ProcessEnv = {}) =>
    spawnSync("/bin/sh", ["-c", command], {
      env: { ...env, ...extra },
      encoding: "utf8",
      detached: true,
      timeout: 4000,
      killSignal: "SIGKILL",
    } as Parameters<typeof spawnSync>[2] & { encoding: "utf8" });
  const exited = async (child: ChildProcess) => {
    if (!child.signalCode) await once(child, "exit");
    return child.signalCode;
  };
  /** A signalled process exits instead of answering. */
  const alive = async (child: ChildProcess) => {
    const answer = once(child.stdout!, "data").then(() => true);
    child.stdin!.write("ping\n");
    return Promise.race([answer, once(child, "exit").then(() => false)]);
  };

  it("rejects an option after the pattern without signalling anything", async () => {
    const own = await start("s1", "own");
    const res = run(`pkill -f "${tag}-own" -n`);
    expect(res.status).toBe(2);
    expect(res.stderr).toContain("Put options first");
    expect(await alive(own)).toBe(true);
  });

  it("stops this session's processes and skips other sessions and the user's", async () => {
    const own = await start("s1", "a");
    const otherSession = await start("s2", "a");
    const unmarked = await start(undefined, "a");
    const res = run(`pkill -f "${tag}-a"`);
    expect(res.status).toBe(0);
    expect(await exited(own)).toBe("SIGTERM");
    expect(await alive(otherSession)).toBe(true);
    expect(await alive(unmarked)).toBe(true);
    expect(res.stderr).toContain(String(otherSession.pid));
    expect(res.stderr).toContain(String(unmarked.pid));
  });

  it("supports signals, clustered options and options with values", async () => {
    const first = await start("s1", "sig");
    expect(run(`pkill -9 -f "${tag}-sig"`).status).toBe(0);
    expect(await exited(first)).toBe("SIGKILL");
    const second = await start("s1", "sig");
    expect(run(`pkill -INT -nf -P ${process.pid} "${tag}-sig"`).status).toBe(0);
    expect(await exited(second)).toBe("SIGINT");
  });

  it("stops a background child whose environment is not readable", () => {
    const res = run(`/bin/sleep 987 & child=$!; pkill -P $$ sleep; wait $child; echo "code=$?"`);
    expect(res.stdout).toContain("code=143");
  });

  it("limits killall by exact name", async () => {
    const name = `mg${process.pid}`;
    const bin = path.join(home, name);
    fs.copyFileSync("/bin/sleep", bin);
    fs.chmodSync(bin, 0o755);
    spawnSync("/usr/bin/codesign", ["-f", "-s", "-", bin]);
    const outside = spawn(bin, ["300"], { detached: true, stdio: "ignore" });
    started.push(outside);
    const res = run(
      `"${bin}" 300 & child=$!; until pgrep -P $$ -x ${name} >/dev/null; do :; done; killall -9 ${name}; wait $child; echo "code=$?"`,
    );
    expect(res.stdout).toContain("code=137");
    expect(res.stderr).toContain(String(outside.pid));
    expect(run(`killall ${name} -9`).status).toBe(2);
    outside.kill("SIGINT");
    expect(await exited(outside)).toBe("SIGINT");
  });

  it("returns 1 when nothing matches", () => {
    expect(run(`pkill -f "${tag}-nothing"`).status).toBe(1);
    expect(run(`killall -q ${tag}`).status).toBe(1);
  });

  it("uses the system command when the user runs it outside an agent", async () => {
    const unmarked = await start(undefined, "user");
    expect(run(`pkill -f "${tag}-user"`, { [PROCESS_GUARD_CORE_PID_ENV]: "" }).status).toBe(0);
    expect(await exited(unmarked)).toBe("SIGTERM");
  });
});

describe("installProcessGuard", () => {
  it("adds the directory to PATH once and leaves other systems alone", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mira-guard-"));
    try {
      const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
      installProcessGuard(home, env, "darwin");
      installProcessGuard(home, env, "darwin");
      expect(env.PATH).toBe([path.join(home, "run", "guard-bin"), "/usr/bin"].join(path.delimiter));
      const linux: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
      installProcessGuard(home, linux, "linux");
      expect(linux).toEqual({ PATH: "/usr/bin" });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
