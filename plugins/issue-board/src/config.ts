import {
  ISSUE_BOARD_PAGE_ID,
  ISSUE_BOARD_PLUGIN_ID,
  ISSUE_SOURCE_KIND,
} from "@mira/issue-api";
import { z } from "zod";

export { ISSUE_BOARD_PAGE_ID, ISSUE_BOARD_PLUGIN_ID };
export const ISSUE_BOARD_SOURCE_ID = ISSUE_SOURCE_KIND;
export const ISSUE_BOARD_DEFAULT_LIMIT = 10;

export const issueBoardSettingsSchema = z.object({
  defaultTeamMode: z
    .boolean()
    .default(true)
    .describe("Start new sessions in team collaboration mode when supported by the runtime"),
  defaultWorktree: z
    .boolean()
    .default(false)
    .describe("Work in an isolated Git worktree when starting issues (requires a Git repository)"),
  defaultPermissionMode: z
    .enum(["review", "default", "auto", "turbo"])
    .default("auto")
    .describe("Default permission mode for new sessions"),
  defaultPromptMode: z
    .enum(["minimal", "full"])
    .default("full")
    .describe("How much context to include in the start prompt"),
  defaultModel: z
    .string()
    .default("")
    .describe("Default model in provider/model[:thinking] format; leave empty to choose automatically"),
  leaseMinutes: z
    .number()
    .int()
    .min(5)
    .max(1440)
    .default(60)
    .describe("Claim lease duration in minutes"),
  authorName: z
    .string()
    .default("")
    .describe("Name shown on comments and claim records; leave empty to use the system username"),
});

export type IssueBoardSettings = z.output<typeof issueBoardSettingsSchema>;
