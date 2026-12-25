import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureSidecarFresh,
  inspectSidecarFreshness,
  sidecarBinaryPath,
} from "../../../scripts/dev-sidecar.ts";

const TRIPLE = "x86_64-test-triple";
const tempDirs: string[] = [];

function setAllMtimes(targetPath: string, seconds: number): void {
  const stat = fs.lstatSync(targetPath);
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(targetPath)) {
      setAllMtimes(path.join(targetPath, entry), seconds);
    }
  }
  fs.utimesSync(targetPath, seconds, seconds);
}

function createRepo(): string {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mira-dev-sidecar-"));
  tempDirs.push(repoRoot);
  fs.mkdirSync(path.join(repoRoot, "apps", "cli", "src"), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, "packages", "app", "src"), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, "adapters", "runtime-pi", "src"), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, "plugins", "all"), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, "apps", "desktop", "src-tauri"), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, "apps", "cli", "src", "index.ts"), "export {};\n");
  fs.writeFileSync(path.join(repoRoot, "packages", "app", "src", "index.ts"), "export {};\n");
  fs.writeFileSync(path.join(repoRoot, "adapters", "runtime-pi", "src", "index.ts"), "export {};\n");
  fs.writeFileSync(path.join(repoRoot, "plugins", "all", "index.ts"), "export {};\n");
  fs.writeFileSync(
    path.join(repoRoot, "apps", "desktop", "src-tauri", "tauri.conf.json"),
    "{}\n",
  );
  fs.writeFileSync(path.join(repoRoot, "package.json"), "{}\n");
  fs.writeFileSync(path.join(repoRoot, "bun.lock"), "\n");
  setAllMtimes(repoRoot, 1_000);
  return repoRoot;
}

function setMtime(targetPath: string, seconds: number): void {
  fs.utimesSync(targetPath, seconds, seconds);
}

function writeArtifact(repoRoot: string, seconds: number): string {
  const outfile = sidecarBinaryPath(repoRoot, TRIPLE);
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  fs.writeFileSync(outfile, "binary");
  setMtime(outfile, seconds);
  return outfile;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("dev sidecar freshness", () => {
  it("reports missing when the sidecar artifact does not exist", () => {
    const repoRoot = createRepo();
    const status = inspectSidecarFreshness(repoRoot, { triple: TRIPLE });
    expect(status.staleReason).toBe("missing");
  });

  it("treats an artifact newer than all inputs as fresh", () => {
    const repoRoot = createRepo();
    writeArtifact(repoRoot, 2_000);
    const status = inspectSidecarFreshness(repoRoot, { triple: TRIPLE });
    expect(status.staleReason).toBeNull();
  });

  it("reports stale when a source file is newer than the artifact", () => {
    const repoRoot = createRepo();
    writeArtifact(repoRoot, 1_000);
    const sourcePath = path.join(repoRoot, "apps", "cli", "src", "index.ts");
    setMtime(sourcePath, 1_500);
    const status = inspectSidecarFreshness(repoRoot, { triple: TRIPLE });
    expect(status.staleReason).toBe(
      `stale (older than ${path.join("apps", "cli", "src", "index.ts")})`,
    );
  });

  it("runs the sidecar build only when the artifact is missing or stale", () => {
    const repoRoot = createRepo();
    let buildCount = 0;
    const runBuild = () => {
      buildCount += 1;
      writeArtifact(repoRoot, Date.now() / 1000 + 1);
    };

    ensureSidecarFresh(repoRoot, { triple: TRIPLE, runBuild });
    expect(buildCount).toBe(1);

    ensureSidecarFresh(repoRoot, { triple: TRIPLE, runBuild });
    expect(buildCount).toBe(1);

    const sourcePath = path.join(repoRoot, "packages", "app", "src", "index.ts");
    const futureSeconds = Date.now() / 1000 + 10;
    fs.utimesSync(sourcePath, futureSeconds, futureSeconds);
    ensureSidecarFresh(repoRoot, { triple: TRIPLE, runBuild });
    expect(buildCount).toBe(2);
  });
});
