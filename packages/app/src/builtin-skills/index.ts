import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Kernel } from "@mira/kernel";
import {
  SKILL_SOURCE_EXTENSION_POINT,
  type SkillSourceProvider,
} from "@mira/tool-api";
import { discoverSkillsInDir } from "../skill-loader.ts";

export const CORE_BUILTIN_SKILLS_PROVIDER_ID = "core.builtin-skills";

export function getBuiltinSkillsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return here;
}

export function createBuiltinSkillsProvider(): SkillSourceProvider {
  const dir = getBuiltinSkillsDir();
  return {
    id: CORE_BUILTIN_SKILLS_PROVIDER_ID,
    listSkills() {
      return discoverSkillsInDir(dir, "plugin", "Built-in");
    },
  };
}

export function registerBuiltinSkills(kernel: Kernel): void {
  const existing = kernel.contributions.getAll<SkillSourceProvider>(
    SKILL_SOURCE_EXTENSION_POINT,
  );
  if (existing.some((p) => p.id === CORE_BUILTIN_SKILLS_PROVIDER_ID)) {
    return;
  }
  kernel.contributions.add(
    SKILL_SOURCE_EXTENSION_POINT,
    createBuiltinSkillsProvider(),
    "core",
  );
}
