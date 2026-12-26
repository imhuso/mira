import type { PromptDisplaySkill, SlashCommandEntry } from "@mira/ui-api";
import {
  lookupSlashCommandEntry,
  useSlashCommandCatalog,
  type SlashCommandCatalog,
} from "../../lib/slash-command-catalog.ts";
import { normalizeSkillName } from "../../lib/user-start-display.ts";
import type { ComposerInlineToken } from "../composer/composer-tokens.ts";
import { UserSlashToken } from "./UserSlashToken.tsx";

function resolveSkillEntry(
  catalog: SlashCommandCatalog,
  name: string,
  description: string | undefined,
): SlashCommandEntry {
  const entry = lookupSlashCommandEntry(catalog, { kind: "skill", skillName: name });
  if (!entry) {
    return {
      name,
      kind: "skill",
      source: "skill",
      description: description ?? "",
      usageCount: 0,
    };
  }
  if (!entry.descriptionKey && !entry.description.trim() && description) {
    return { ...entry, description };
  }
  return entry;
}

/** Skills a start prompt was sent with, as the same inline blocks used in user messages. */
export function StartSkillCapsules({
  skills,
  cwd,
}: {
  readonly skills: readonly PromptDisplaySkill[];
  readonly cwd?: string;
}) {
  const catalog = useSlashCommandCatalog(cwd);
  const named = skills
    .map((skill) => ({ name: normalizeSkillName(skill.name), description: skill.description }))
    .filter((skill) => skill.name.length > 0);
  if (named.length === 0) return null;

  return (
    <div className="flex max-w-full flex-wrap items-center justify-end gap-1">
      {named.map(({ name, description }) => {
        const token: ComposerInlineToken = {
          kind: "skill",
          from: 0,
          to: 0,
          raw: `/${name}`,
          label: `/${name}`,
          skillName: name,
          clickable: false,
        };
        return (
          <UserSlashToken
            key={name}
            token={token}
            entry={resolveSkillEntry(catalog, name, description)}
          />
        );
      })}
    </div>
  );
}
