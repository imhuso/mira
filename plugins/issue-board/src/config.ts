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
    .describe("开工时让新会话进入团队协作模式（运行时支持时生效）"),
  defaultWorktree: z
    .boolean()
    .default(false)
    .describe("开工时在独立工作副本中工作（需要 Git 仓库）"),
  defaultPermissionMode: z
    .enum(["review", "default", "auto", "turbo"])
    .default("auto")
    .describe("新会话默认权限模式"),
  defaultPromptMode: z
    .enum(["minimal", "full"])
    .default("full")
    .describe("开工提示词包含的上下文多少"),
  defaultModel: z
    .string()
    .default("")
    .describe("默认开工模型，格式：来源/模型[:思考强度]；留空自动选择"),
  leaseMinutes: z
    .number()
    .int()
    .min(5)
    .max(1440)
    .default(60)
    .describe("认领有效时长（分钟）"),
  authorName: z
    .string()
    .default("")
    .describe("评论与认领记录里显示的名字；留空使用系统用户名"),
});

export type IssueBoardSettings = z.output<typeof issueBoardSettingsSchema>;
