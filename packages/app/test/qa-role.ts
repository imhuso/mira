import type { Kernel } from "@mira/kernel";
import { ROLE_EXTENSION_POINT_ID } from "../src/role-registry.ts";

/** Registers a `qa` gate role, which Mira does not ship, for tests that need gate verdicts. */
export function addQaRole(kernel: Kernel): void {
  kernel.contributions.add(
    ROLE_EXTENSION_POINT_ID,
    {
      id: "qa",
      description: "Runs checks and records the gate verdict",
      systemPrompt: "Verify the change by running checks.",
      reviewsPeers: true,
    },
    "test",
  );
}
