import type { ToolDefinition } from "@mira/tool-api";
import type { EditMode } from "./mode-resolver.ts";

const HASHLINE_DESCRIPTION = [
  "Edit files via hashline patches anchored to `[path#TAG]` from `read`/`grep`:",
  "- `[path/to/file.ts#TAG]` (4-hex tag; stale tags rejected)",
  "- `PUT N.=M:` replace lines N..M with `+` lines (lone `+` = blank line; optional `N:ab.=M:cd:`)",
  "- `PUT <N:` / `PUT >N:` / `PUT >$:` insert before N / after N / at EOF",
  "- `CUT N.=M` delete lines N..M (`CUT N.=M @name` + `PUT >K @name` moves lines); `MV new/path` / `REM`",
].join("\n");

const REPLACE_DESCRIPTION =
  "Edit a file by replacing exact/indent-matched `old_string` -> `new_string` (empty `old_string` creates a missing file; use `edits[]` for multi-hunk edits in one file).";

const PATCH_DESCRIPTION =
  "Apply a unified diff (`@@ ... @@` or `*** Begin Patch`) with 2-3 context lines per hunk.";

export function buildEditToolDefinition(mode: EditMode): ToolDefinition {
  if (mode === "replace") {
    return {
      name: "edit",
      variant: "replace",
      description: REPLACE_DESCRIPTION,
      inputSchema: {
        type: "object",
        required: ["path"],
        properties: {
          path: { type: "string" },
          old_string: { type: "string" },
          new_string: { type: "string" },
          replace_all: { type: "boolean" },
          edits: {
            type: "array",
            items: {
              type: "object",
              required: ["old_string", "new_string"],
              properties: {
                old_string: { type: "string" },
                new_string: { type: "string" },
                replace_all: { type: "boolean" },
              },
            },
          },
        },
      },
      annotations: {
        title: "Edit File",
        readOnlyHint: false,
      },
      toolClass: "workspace-write",
    };
  }

  if (mode === "patch") {
    return {
      name: "edit",
      variant: "patch",
      description: PATCH_DESCRIPTION,
      inputSchema: {
        type: "object",
        required: ["patch"],
        properties: {
          patch: { type: "string" },
          path: { type: "string" },
        },
      },
      annotations: {
        title: "Edit File",
        readOnlyHint: false,
      },
      toolClass: "workspace-write",
    };
  }

  return {
    name: "edit",
    variant: "hashline",
    description: HASHLINE_DESCRIPTION,
    inputSchema: {
      type: "object",
      properties: {
        patch: {
          type: "string",
          description: "Hashline patch with `[path#TAG]` and `PUT`/`CUT`/`MV`/`REM`.",
        },
        path: { type: "string" },
        tag: { type: "string" },
        edits: {
          type: "array",
          items: {
            type: "object",
            properties: {
              op: { type: "string", enum: ["put", "cut", "insert"] },
              start: { type: "integer" },
              end: { type: "integer" },
              line: { type: "integer" },
              content: { type: "string" },
            },
          },
        },
      },
    },
    annotations: {
      title: "Edit File",
      readOnlyHint: false,
    },
    toolClass: "workspace-write",
  };
}
