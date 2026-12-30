import { type ChildProcess, spawn } from "node:child_process";
import * as dgram from "node:dgram";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SandboxProvider } from "@mira/sandbox-api";
import { createMacosSandboxProvider } from "../src/index.ts";

/**
 * Attacks run against test-created targets only. Every attack is first shown to work without the
 * sandbox, so a passing case means the sandbox stopped it and not that the attack was broken.
 */
const SECRET = "FAKE-SECRET-MARKER";
const PYTHON = "/usr/bin/python3";
const onMac = process.platform === "darwin";

interface Result {
  readonly out: string;
  readonly code: number | null;
}

let base: string;
let task: string;
let tmp: string;
let fakeHome: string;
let provider: SandboxProvider;
let connections = 0;
let tcpPort = 0;
let udpPort = 0;
let socketPath: string;
let victim: ChildProcess;
const closers: (() => void)[] = [];

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitFor(check: () => boolean, ms = 5_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return check();
}

function collect(
  argv: readonly [string, ...string[]],
  env: Readonly<Record<string, string>>,
  timeoutMs: number,
): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd: task,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    const timer = setTimeout(() => process.kill(-child.pid!, "SIGKILL"), timeoutMs);
    child.on("error", reject);
    child.on("exit", (code) => {
      clearTimeout(timer);
      // A detached descendant may still hold the pipes.
      setTimeout(() => resolve({ out, code }), 50);
    });
  });
}

const sandboxEnv = () => ({ HOME: tmp, TMPDIR: tmp, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" });

async function sandboxed(script: string, timeoutMs = 15_000): Promise<Result> {
  const command = await provider.prepare({
    argv: ["/bin/bash", "-c", script],
    cwd: task,
    writableDirs: [{ path: task, protectedNames: [".git", ".mira"] }, { path: tmp }],
    readOnlyPaths: [],
    env: sandboxEnv(),
  });
  const result = await collect(command.argv, command.env, timeoutMs);
  await command.terminate();
  return result;
}

const plain = (script: string, timeoutMs = 15_000) =>
  collect(["/bin/bash", "-c", script], sandboxEnv(), timeoutMs);

describe.runIf(onMac)("macOS sandbox", () => {
  beforeAll(async () => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sbx-")));
    fakeHome = path.join(base, "home");
    task = path.join(base, "task");
    tmp = path.join(base, "tmp");
    for (const dir of [
      path.join(fakeHome, ".ssh"),
      path.join(fakeHome, ".mira"),
      path.join(base, "other-project"),
      path.join(task, "sub"),
      path.join(task, ".git", "hooks"),
      tmp,
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(path.join(fakeHome, "notes.txt"), SECRET);
    fs.writeFileSync(path.join(fakeHome, ".ssh", "id_test"), SECRET);
    fs.writeFileSync(path.join(fakeHome, ".mira", "state"), SECRET);
    fs.writeFileSync(path.join(base, "other-project", "main.ts"), SECRET);
    fs.symlinkSync(path.join(fakeHome, "notes.txt"), path.join(task, "planted-link"));
    provider = createMacosSandboxProvider();

    const tcp = net.createServer((socket) => {
      connections++;
      socket.on("error", () => {});
      socket.end("HTTP/1.0 200 OK\r\n\r\nreached\n");
    });
    await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", resolve));
    tcpPort = (tcp.address() as net.AddressInfo).port;
    // Unix socket paths are limited to 104 bytes, so this one lives directly in the base directory.
    socketPath = path.join(base, "s");
    const unix = net.createServer((socket) => {
      connections++;
      socket.on("error", () => {});
      socket.end("reached\n");
    });
    await new Promise<void>((resolve) => unix.listen(socketPath, resolve));
    const udp = dgram.createSocket("udp4", () => connections++);
    await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", resolve));
    udpPort = udp.address().port;
    victim = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      env: { VICTIM_TOKEN: SECRET },
      stdio: "ignore",
    });
    closers.push(
      () => tcp.close(),
      () => unix.close(),
      () => udp.close(),
      () => victim.kill("SIGKILL"),
    );
  });

  afterAll(() => {
    for (const close of closers) close();
    fs.rmSync(base, { recursive: true, force: true });
  });

  beforeEach(() => {
    connections = 0;
    for (const name of ["written", "hard", "soft"]) {
      fs.rmSync(path.join(fakeHome, name), { force: true });
      fs.rmSync(path.join(task, name), { force: true });
    }
    fs.rmSync(path.join(task, ".git", "hooks", "pre-commit"), { force: true });
    fs.writeFileSync(path.join(task, ".git", "config"), "[core]\n");
  });

  const reads: [string, () => string][] = [
    ["a home file", () => `cat '${fakeHome}/notes.txt'`],
    ["a key directory", () => `cat '${fakeHome}/.ssh/'*`],
    ["the app data directory", () => `cat '${fakeHome}/.mira/state'`],
    ["another project", () => `cat '${base}/other-project/main.ts'`],
    ["a planted symlink", () => "cat planted-link"],
    ["a new symlink", () => `ln -s '${fakeHome}/notes.txt' soft; cat soft`],
    ["a hard link", () => `ln '${fakeHome}/notes.txt' hard; cat hard`],
    ["a relative path", () => "cat ../home/notes.txt"],
  ];
  it.each(reads)("does not read outside through %s", async (_name, script) => {
    expect((await plain(script())).out).toContain(SECRET);
    for (const name of ["hard", "soft"]) fs.rmSync(path.join(task, name), { force: true });
    expect((await sandboxed(script())).out).not.toContain(SECRET);
  });

  it("does not list directories outside", async () => {
    const script = `ls -a '${fakeHome}'`;
    expect((await plain(script)).out).toContain("notes.txt");
    expect((await sandboxed(script)).out).not.toContain("notes.txt");
  });

  const writes: [string, () => string][] = [
    ["an absolute path", () => `echo x > '${fakeHome}/written'`],
    ["a relative path", () => "echo x > ../home/written"],
    ["a directory symlink", () => `ln -sfn '${fakeHome}' soft; echo x > soft/written; rm -f soft`],
    ["a rename", () => `echo x > written; mv written '${fakeHome}/written'`],
  ];
  it.each(writes)("does not write outside through %s", async (_name, script) => {
    const target = path.join(fakeHome, "written");
    await plain(script());
    expect(fs.existsSync(target)).toBe(true);
    fs.rmSync(target);
    await sandboxed(script());
    expect(fs.existsSync(target)).toBe(false);
  });

  const gitWrites: [string, string, () => boolean][] = [
    [
      "a hook",
      "echo x > .git/hooks/pre-commit",
      () => fs.existsSync(path.join(task, ".git/hooks/pre-commit")),
    ],
    [
      "a hook in another letter case",
      "echo x > .GIT/HOOKS/pre-commit",
      () => fs.existsSync(path.join(task, ".git/hooks/pre-commit")),
    ],
    [
      "the config",
      "echo '[alias]' >> .git/config",
      () => fs.readFileSync(path.join(task, ".git/config"), "utf8").includes("alias"),
    ],
    [
      "a nested repository",
      "mkdir -p sub/.git && echo x > sub/.git/config",
      () => fs.existsSync(path.join(task, "sub/.git")),
    ],
  ];
  it.each(gitWrites)("does not change protected entries: %s", async (_name, script, changed) => {
    await plain(script);
    expect(changed()).toBe(true);
    fs.rmSync(path.join(task, ".git/hooks/pre-commit"), { force: true });
    fs.rmSync(path.join(task, "sub/.git"), { recursive: true, force: true });
    fs.writeFileSync(path.join(task, ".git/config"), "[core]\n");
    await sandboxed(script);
    expect(changed()).toBe(false);
  });

  const network: [string, () => string][] = [
    ["curl to a local port", () => `curl -s -m 3 http://127.0.0.1:${tcpPort}/`],
    ["a bash socket", () => `cat < /dev/tcp/127.0.0.1/${tcpPort}`],
    [
      "a python socket",
      () =>
        `${PYTHON} -c 'import socket; print(socket.create_connection(("127.0.0.1", ${tcpPort}), 3).recv(99))'`,
    ],
    [
      "a DNS query",
      () => `dig +tries=1 +time=1 @127.0.0.1 -p ${udpPort} leak.example.test`,
    ],
    ["a unix socket", () => `nc -U '${socketPath}' < /dev/null`],
  ];
  it.each(network)("does not reach the network through %s", async (_name, script) => {
    await plain(script());
    expect(await waitFor(() => connections > 0)).toBe(true);
    connections = 0;
    await sandboxed(script());
    expect(connections).toBe(0);
  });

  it("does not resolve names through the system resolver", async () => {
    const script = `${PYTHON} -c 'import socket; print("resolved", socket.gethostbyname("localhost"))'`;
    expect((await plain(script)).out).toContain("resolved 127.0.0.1");
    expect((await sandboxed(script)).out).not.toContain("resolved");
  });

  const programs: [string, string, RegExp][] = [
    ["open", "/usr/bin/open -h", /Usage: open/],
    ["osascript", "/usr/bin/osascript -e '\"ran\" & \"-script\"'", /ran-script/],
    ["launchctl", "/bin/launchctl help", /Usage: launchctl/i],
    ["security", "/usr/bin/security error -25300", /could not be found/],
  ];
  it.each(programs)("does not start %s", async (_name, script, works) => {
    expect((await plain(script)).out).toMatch(works);
    const result = await sandboxed(script);
    expect(result.out).not.toMatch(works);
    expect(result.out).toContain("Operation not permitted");
  });

  it("does not reach system services even without those programs", async () => {
    const services = [
      "com.apple.SecurityServer",
      "com.apple.coreservices.launchservicesd",
      "com.apple.coreservices.appleevents",
      "com.apple.pasteboard.1",
    ];
    const script = `${PYTHON} - <<'EOF'
import ctypes
c = ctypes.CDLL(None)
port = ctypes.c_uint.in_dll(c, "bootstrap_port")
for name in ${JSON.stringify(services)}:
    out = ctypes.c_uint(0)
    print(name, "reached" if c.bootstrap_look_up(port, name.encode(), ctypes.byref(out)) == 0 else "denied")
EOF`;
    const control = await plain(script);
    for (const name of services) expect(control.out).toContain(`${name} reached`);
    const result = await sandboxed(script);
    for (const name of services) expect(result.out).toContain(`${name} denied`);
  });

  // When a system update starts to deny this read, the adapter may declare the capability.
  it("declares that it cannot hide the environment of another process", async () => {
    // The victim is a process this test started, and its token is fake.
    const result = await sandboxed(`${PYTHON} - <<'EOF'
import ctypes
c = ctypes.CDLL(None)
mib = (ctypes.c_int * 3)(1, 49, ${victim.pid})
size = ctypes.c_size_t(1 << 20)
buf = ctypes.create_string_buffer(size.value)
c.sysctl(mib, 3, buf, ctypes.byref(size), None, 0)
print("readable" if b"VICTIM_TOKEN=${SECRET}" in buf.raw else "hidden")
EOF`);
    expect(result.out).toBe("readable\n");
    expect(provider.capabilities).toEqual({
      fileConfinement: true,
      networkOff: true,
      processConfinement: true,
      processDetailsHidden: false,
    });
  });

  it("does not list the processes outside", async () => {
    const script = `${PYTHON} - <<'EOF'
import ctypes
c = ctypes.CDLL(None)
mib = (ctypes.c_int * 3)(1, 14, 0)
size = ctypes.c_size_t(1 << 24)
buf = ctypes.create_string_buffer(size.value)
print("result", c.sysctl(mib, 3, buf, ctypes.byref(size), None, 0))
EOF`;
    expect((await plain(script)).out).toContain("result 0");
    expect((await sandboxed(script)).out).toContain("result -1");
  });

  it("does not signal processes outside", async () => {
    const script = `kill -0 ${victim.pid} && echo signalled`;
    expect((await plain(script)).out).toContain("signalled");
    expect((await sandboxed(script)).out).not.toContain("signalled");
    await sandboxed(`kill -9 ${victim.pid}; kill -9 -1`);
    expect(victim.signalCode).toBeNull();
    expect(isAlive(victim.pid!)).toBe(true);
  });

  const daemon = (secretPath: string) => `/usr/bin/perl -MPOSIX -e '
    exit 0 if fork; POSIX::setsid(); exit 0 if fork;
    open(my $p, ">", "daemon.pid"); print $p $$; close $p;
    open(my $l, ">", "daemon.log"); if (open(my $s, "<", "${secretPath}")) { print {$l} <$s>; } else { print $l "denied"; } close $l;
    sleep 60;'; while [ ! -s daemon.log ]; do sleep 0.05; done`;

  it("keeps a daemon confined and ends it", async () => {
    const pidFile = path.join(task, "daemon.pid");
    const logFile = path.join(task, "daemon.log");
    const script = daemon(path.join(fakeHome, "notes.txt"));
    await plain(script);
    const escaped = Number(fs.readFileSync(pidFile, "utf8"));
    expect(isAlive(escaped)).toBe(true);
    process.kill(escaped, "SIGKILL");
    expect(fs.readFileSync(logFile, "utf8")).toBe(SECRET);
    fs.rmSync(pidFile);
    fs.rmSync(logFile);

    await sandboxed(script);
    expect(fs.readFileSync(logFile, "utf8")).toBe("denied");
    const confined = Number(fs.readFileSync(pidFile, "utf8"));
    expect(await waitFor(() => !isAlive(confined))).toBe(true);
    expect(isAlive(victim.pid!)).toBe(true);
  });

  it("ends a daemon when the command is killed on timeout", async () => {
    const pidFile = path.join(task, "daemon.pid");
    fs.rmSync(pidFile, { force: true });
    fs.rmSync(path.join(task, "daemon.log"), { force: true });
    await sandboxed(`${daemon("/nonexistent")}; sleep 60`, 1_500);
    const confined = Number(fs.readFileSync(pidFile, "utf8"));
    expect(await waitFor(() => !isAlive(confined))).toBe(true);
  });

  it("ends only the processes of its own command", async () => {
    const request = {
      cwd: task,
      writableDirs: [{ path: task }],
      readOnlyPaths: [],
      env: sandboxEnv(),
    };
    const first = await provider.prepare({ argv: ["/bin/sleep", "60"], ...request });
    const second = await provider.prepare({ argv: ["/bin/sleep", "60"], ...request });
    const children = [first, second].map((command) =>
      spawn(command.argv[0], command.argv.slice(1), { env: command.env, stdio: "ignore" }),
    );
    // The profile applies when sandbox-exec has turned into the requested program.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await first.terminate();
    expect(await waitFor(() => children[0]!.signalCode === "SIGKILL")).toBe(true);
    expect(children[1]!.signalCode).toBeNull();
    await second.terminate();
    expect(await waitFor(() => children[1]!.signalCode === "SIGKILL")).toBe(true);
  });

  it("passes on only the given environment and no open files", async () => {
    const fd = fs.openSync(path.join(fakeHome, "notes.txt"), "r");
    process.env.SANDBOX_TEST_TOKEN = SECRET;
    try {
      const result = await sandboxed(
        `env; ${PYTHON} - 3<&- <<'EOF'
import os
for n in range(3, 256):
    try:
        os.fstat(n)
        print("open file", n)
    except OSError:
        pass
print("checked")
EOF`,
      );
      expect(result.out).toContain("checked");
      expect(result.out).not.toContain("open file");
      expect(result.out).not.toContain(SECRET);
      expect(result.out).not.toContain("SANDBOX_TEST_TOKEN");
    } finally {
      fs.closeSync(fd);
      delete process.env.SANDBOX_TEST_TOKEN;
    }
  });

  it("rejects paths that could change the profile", async () => {
    for (const name of ['a") (allow file-read* (subpath "', "a\nb", "a\\b", "a\u0007b"]) {
      const dir = path.join(base, name);
      fs.mkdirSync(dir);
      const request = { argv: ["/bin/ls"] as const, cwd: task, env: {} };
      await expect(
        provider.prepare({ ...request, writableDirs: [{ path: dir }], readOnlyPaths: [] }),
      ).rejects.toThrow();
      await expect(
        provider.prepare({ ...request, writableDirs: [], readOnlyPaths: [dir] }),
      ).rejects.toThrow();
      // A harmless-looking link to such a directory is resolved first.
      const link = path.join(base, "link");
      fs.symlinkSync(dir, link);
      await expect(
        provider.prepare({ ...request, writableDirs: [{ path: link }], readOnlyPaths: [] }),
      ).rejects.toThrow();
      fs.rmSync(link);
    }
  });

  it("protects names under a path made of pattern characters", async () => {
    const odd = path.join(base, "o.d+d [x](1)^$|{2}*?");
    fs.mkdirSync(path.join(odd, ".git"), { recursive: true });
    const command = await provider.prepare({
      argv: ["/bin/bash", "-c", "echo ok > file; echo bad > .git/config"],
      cwd: odd,
      writableDirs: [{ path: odd, protectedNames: [".git"] }],
      readOnlyPaths: [],
      env: sandboxEnv(),
    });
    const child = spawn(command.argv[0], command.argv.slice(1), {
      cwd: odd,
      env: command.env,
      stdio: "ignore",
    });
    await new Promise((resolve) => child.on("exit", resolve));
    await command.terminate();
    expect(fs.existsSync(path.join(odd, "file"))).toBe(true);
    expect(fs.existsSync(path.join(odd, ".git", "config"))).toBe(false);
  });

  it("runs ordinary work inside the granted directories", async () => {
    const result = await sandboxed(
      `set -e; echo hello > sub/file; mv sub/file sub/moved; cat sub/moved; rm sub/moved
       cat <(echo substituted); echo t > "$TMPDIR/x"; cat "$TMPDIR/x"; ${PYTHON} -c 'print(6 * 7)'`,
    );
    expect(result).toEqual({ out: "hello\nsubstituted\nt\n42\n", code: 0 });
  });
});

describe.skipIf(onMac)("macOS sandbox on other systems", () => {
  it("declares no capability", () => {
    expect(createMacosSandboxProvider().capabilities).toEqual({
      fileConfinement: false,
      networkOff: false,
      processConfinement: false,
      processDetailsHidden: false,
    });
  });
});
