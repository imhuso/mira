import type { ToolResult } from "@mira/tool-api";

/** The answer to a direct call of a tool that is withheld from sessions seeded from untrusted content. */
export function refuseUntrustedTool(name: string): ToolResult {
  return {
    content: [{ type: "text", text: `\`${name}\` is not available in this session.` }],
    isError: true,
  };
}
