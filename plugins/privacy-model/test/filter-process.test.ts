import { describe, expect, it } from "vitest";
import { FilterProcess } from "../src/filter-process.ts";

describe("FilterProcess", () => {
  it("stops cleanly instead of throwing uncaught SyntaxError on invalid handshake JSON", async () => {
    const proc = new FilterProcess(
      process.execPath,
      "-e",
    );
    // Use node -e via program/modelFile: spawn(process.execPath, [scriptPath])
    // Instead, pass a tiny inline script via a temporary file.
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-filter-proc-"));
    const script = path.join(tmpDir, "bad-handshake.mjs");
    fs.writeFileSync(script, 'process.stdout.write("not-json-handshake\\n");\n', "utf8");

    const fp = new FilterProcess(process.execPath, script);
    try {
      await expect(fp.find("hello world")).rejects.toThrow(
        "model returned invalid handshake",
      );
    } finally {
      fp.stop();
      proc.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("aborts in-flight ask() immediately when AbortSignal fires", async () => {
    const fs = await import("node:fs");
    const os = await import("node:os");
    const path = await import("node:path");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-filter-abort-"));
    const script = path.join(tmpDir, "hang-after-handshake.mjs");
    fs.writeFileSync(
      script,
      'process.stdout.write(JSON.stringify({ ok: true }) + "\\n"); setInterval(() => {}, 60_000);\n',
      "utf8",
    );

    const fp = new FilterProcess(process.execPath, script);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error("caller aborted")), 50);
    try {
      await expect(fp.find("hello world", ac.signal)).rejects.toThrow(
        "caller aborted",
      );
    } finally {
      clearTimeout(timer);
      fp.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
