import { describe, expect, it } from "vitest";
import { CoreWsClient } from "../src/lib/core-client.ts";

describe("CLI parity enforcement in desktop UI", () => {
  it("CoreWsClient enforces UiClient contract and rejects unregistered commands", async () => {
    const client = new CoreWsClient();
    // Simulate populated command registry
    (client as unknown as { registeredCommands: Map<string, unknown> }).registeredCommands.set(
      "core.info",
      {
        id: "core.info",
        domain: "core",
        action: "info",
        description: "Core info",
        inputSchema: { type: "object" },
      },
    );

    await expect(
      client.dispatch({ name: "unregistered.secretAction", payload: {} }),
    ).rejects.toThrow(/not in the Core command registry/i);
  });
});
