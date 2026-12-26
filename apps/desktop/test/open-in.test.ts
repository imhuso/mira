import type { OpenInTargetInfo } from "@mira/ui-api";
import { describe, expect, it } from "vitest";
import {
  filterTargetsForKind,
  groupOpenInTargets,
  resolveOpenInTargetPath,
} from "../src/components/open-in/OpenInAppIcon.tsx";
import { fallbackFileManager } from "../src/store/open-in-store.ts";

const SAMPLE_TARGETS: readonly OpenInTargetInfo[] = [
  { id: "vscode", label: "VS Code", category: "editor", supportsFileLine: true },
  { id: "ghostty", label: "Ghostty", category: "terminal" },
  {
    id: "finder",
    label: "Finder",
    category: "file-manager",
    builtinKey: "finder",
  },
  { id: "github-desktop", label: "GitHub Desktop", category: "git" },
];

describe("OpenInControl helpers", () => {
  it("resolves workspace-relative paths against cwd while preserving absolute and ~/ paths", () => {
    expect(resolveOpenInTargetPath("src/App.tsx", "/Users/dev/mira")).toBe(
      "/Users/dev/mira/src/App.tsx",
    );
    expect(resolveOpenInTargetPath("./README.md", "/Users/dev/mira/")).toBe(
      "/Users/dev/mira/README.md",
    );
    expect(
      resolveOpenInTargetPath("/Users/dev/.mira/AGENTS.md", "/Users/dev/mira"),
    ).toBe("/Users/dev/.mira/AGENTS.md");
    expect(
      resolveOpenInTargetPath("~/.mira/config.yml", "/Users/dev/mira"),
    ).toBe("~/.mira/config.yml");
  });

  it("includes git clients for projects and worktrees, and omits git clients for individual files", () => {
    expect(
      filterTargetsForKind(SAMPLE_TARGETS, "project").map((t) => t.id),
    ).toEqual(["vscode", "ghostty", "finder", "github-desktop"]);
    expect(
      filterTargetsForKind(SAMPLE_TARGETS, "worktree").map((t) => t.id),
    ).toEqual(["vscode", "ghostty", "finder", "github-desktop"]);
    expect(
      filterTargetsForKind(SAMPLE_TARGETS, "file").map((t) => t.id),
    ).toEqual(["vscode", "ghostty", "finder"]);
  });

  it("falls back to each platform's own file manager", () => {
    expect(fallbackFileManager("MacIntel", true).id).toBe("finder");
    expect(fallbackFileManager("Win32", false).id).toBe("explorer");
    expect(fallbackFileManager("Linux x86_64", false).id).toBe("files");
  });

  it("groups targets in canonical category order", () => {
    const grouped = groupOpenInTargets(SAMPLE_TARGETS, "worktree");
    expect(grouped.map((g) => g.category)).toEqual([
      "editor",
      "terminal",
      "file-manager",
      "git",
    ]);
  });
});
