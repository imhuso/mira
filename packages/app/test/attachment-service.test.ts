import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Kernel } from "@mira/kernel";
import type { AgentRuntime, RuntimeSession, UserInput } from "@mira/runtime-api";
import { afterEach, describe, expect, it } from "vitest";
import { AttachmentService, CoreRpcRouter } from "../src/index.ts";

// Minimal valid 1x1 transparent PNG
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

describe("AttachmentService & image RPC commands", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("saves base64 images content-addressed, deduplicates identical bytes, and rejects non-images", () => {
    const dir = makeTempDir("mira-att-save-");
    const svc = new AttachmentService(dir);

    const saved1 = svc.saveImage({
      dataBase64: `data:image/png;base64,${TINY_PNG_BASE64}`,
      name: "screenshot.png",
    });
    expect(saved1.mimeType).toBe("image/png");
    expect(saved1.name).toBe("screenshot.png");
    expect(fs.existsSync(saved1.path)).toBe(true);

    const saved2 = svc.saveImage({
      dataBase64: TINY_PNG_BASE64,
    });
    expect(saved2.path).toBe(saved1.path);
    expect(saved2.size).toBe(saved1.size);

    expect(() =>
      svc.saveImage({
        dataBase64: Buffer.from("not an image at all").toString("base64"),
      }),
    ).toThrow(/Unsupported or unrecognized image format/i);
  });

  it("normalizes quoted, shell-escaped, file://, @relative, and macOS Narrow No-Break Space paths", () => {
    const wsDir = makeTempDir("mira-att-ws-");
    const svc = new AttachmentService(path.join(wsDir, ".att"));

    const pngBytes = Buffer.from(TINY_PNG_BASE64, "base64");
    const spacedImg = path.join(wsDir, "My Screenshot (1).png");
    fs.writeFileSync(spacedImg, pngBytes);

    // macOS screenshot filename with U+202F Narrow No-Break Space
    const macNnbspImg = path.join(wsDir, "Screenshot 10.25.00\u202FAM.png");
    fs.writeFileSync(macNnbspImg, pngBytes);

    const subDir = path.join(wsDir, "assets");
    fs.mkdirSync(subDir);
    const svgImg = path.join(subDir, "logo.svg");
    fs.writeFileSync(
      svgImg,
      '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>',
    );

    const codeFile = path.join(wsDir, "secret.env");
    fs.writeFileSync(codeFile, "API_KEY=secret");

    const items = svc.resolvePaths(
      [
        `'${spacedImg}'`,
        spacedImg.replace(/ /g, "\\ ").replace(/\(/g, "\\(").replace(/\)/g, "\\)"),
        `file://${encodeURI(spacedImg)}`,
        path.join(wsDir, "Screenshot 10.25.00 AM.png"), // regular space matching U+202F file
        "@assets/logo.svg",
        "secret.env",
        "assets",
        "missing.png",
      ],
      wsDir,
    );

    expect(items[0]).toMatchObject({ exists: true, kind: "image", path: spacedImg, mimeType: "image/png" });
    expect(items[1]).toMatchObject({ exists: true, kind: "image", path: spacedImg });
    expect(items[2]).toMatchObject({ exists: true, kind: "image", path: spacedImg });
    expect(items[3]).toMatchObject({ exists: true, kind: "image", path: macNnbspImg });
    expect(items[4]).toMatchObject({ exists: true, kind: "image", path: svgImg, mimeType: "image/svg+xml" });
    expect(items[5]).toMatchObject({ exists: true, kind: "file", path: codeFile });
    expect(items[6]).toMatchObject({ exists: true, kind: "directory", path: subDir });
    expect(items[7]).toMatchObject({ exists: false, kind: "missing" });

    // Security check: readImage serves real images as dataUrl, never non-image files
    const readOk = svc.readImage("assets/logo.svg", wsDir);
    expect(readOk.exists).toBe(true);
    expect(readOk.dataUrl?.startsWith("data:image/svg+xml;base64,")).toBe(true);

    const readEnv = svc.readImage("secret.env", wsDir);
    expect(readEnv.exists).toBe(false);
    expect(readEnv.dataUrl).toBeUndefined();
  });

  it("supports image-only session.prompt, --image param, @image enrichment, and rollback attachment restore", async () => {
    const wsDir = makeTempDir("mira-rpc-img-");
    const attDir = path.join(wsDir, "att-store");
    const pngPath = path.join(wsDir, "ui-mock.png");
    fs.writeFileSync(pngPath, Buffer.from(TINY_PNG_BASE64, "base64"));

    const receivedInputs: UserInput[] = [];
    const runtime: AgentRuntime = {
      id: "stub",
      capabilities: () => ({
        subagents: false,
        sessionResume: false,
        thinkingStream: true,
        approvalCallback: false,
        mcp: false,
        modelSwitching: true,
        modelProviders: false,
        costTracking: false,
        rewind: "in-place",
        steer: true,
        listModels: true,
        modelSwitchInTurn: true,
        permissionModes: ["review", "default", "auto", "turbo"],
      }),
      async createSession(): Promise<RuntimeSession> {
        return {
          ref: { runtimeId: "stub", sessionId: "s-img-1" },
          async *prompt(input) {
            receivedInputs.push(input);
            yield { type: "text.delta", text: "saw image" };
            yield { type: "turn.end", reason: "done" };
          },
          async abort() {},
          async setModel() {},
          async respond() {},
          async dispose() {},
        };
      },
      async resumeSession() {
        throw new Error("not implemented");
      },
      async listModels() {
        return [{ id: "m1", name: "M1", provider: "p1" }];
      },
      supportedApis: () => [],
    };

    const kernel = new Kernel();
    kernel.services.register("runtime", runtime, "test");
    const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, {
      attachmentsDir: attDir,
    });

    await router.dispatch("session.create", {
      cwd: wsDir,
      model: { id: "m1", provider: "p1" },
    });

    // 1. Image-only prompt via `image` parameter (no text!)
    await router.dispatch("session.prompt", {
      sessionId: "s-img-1",
      image: "ui-mock.png",
      wait: true,
    });
    expect(receivedInputs).toHaveLength(1);
    expect(receivedInputs[0]?.text).toBe("");
    expect(receivedInputs[0]?.attachments).toEqual([
      expect.objectContaining({
        type: "image",
        path: pngPath,
        name: "ui-mock.png",
        mimeType: "image/png",
      }),
    ]);

    // Session auto-titled from image name when text was empty
    const summary = (await router.dispatch("session.get", {
      sessionId: "s-img-1",
    })) as { title?: string };
    expect(summary.title).toBe("ui-mock.png");

    // 2. Rollback returns the turn's attachments so Composer restores them
    const rb = (await router.dispatch("session.rollback", {
      sessionId: "s-img-1",
      turnIndex: 0,
    })) as { promptText: string; attachments?: Array<{ path?: string }> };
    expect(rb.promptText).toBe("");
    expect(rb.attachments?.[0]?.path).toBe(pngPath);

    await kernel.dispose();
  });
});
