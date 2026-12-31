import { createKernel } from "@mira/kernel";
import { SKIN_FIGURE_STATES } from "@mira/ui-api";
import { expect, it } from "vitest";
import { SkinService } from "../../../packages/app/src/skin-service.ts";
import { skinMiraPlugin, STARLET } from "../src/index.ts";

it("provides a skin with every state, whose images all exist and fit", async () => {
  // Shows both kinds of work animation.
  const states = STARLET.slots!["composer.figure"]!.states;
  expect([states.running?.roam, states.editing?.roam]).toEqual([true, undefined]);
  const kernel = createKernel();
  const service = new SkinService(kernel);
  kernel.register(skinMiraPlugin);
  await kernel.reconcile();

  expect(await service.check()).toEqual({ checked: 1, problems: [] });
  for (const slot of ["composer.figure", "home.figure"] as const) {
    expect(Object.keys(STARLET.slots![slot]!.states).sort()).toEqual([...SKIN_FIGURE_STATES].sort());
  }
});
