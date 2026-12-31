import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { definePlugin, type PluginManifest } from "@mira/kernel";
import {
  COMMAND_CONTRIBUTION_POINT,
  isSkinId,
  UI_SKIN_CONTRIBUTION_POINT,
  type CommandDefinition,
  type SkinContribution,
  type SkinManifest,
} from "@mira/ui-api";
import { z } from "zod";
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";
import pluginReadme from "../README.md" with { type: "text" };
import pluginReadmeZh from "../README.zh-CN.md" with { type: "text" };

const settingsSchema = z.object({});

function readSkin(dir: string): SkinContribution {
  const root = fs.realpathSync(dir);
  return {
    manifest: JSON.parse(fs.readFileSync(path.join(root, "skin.json"), "utf8")) as unknown,
    readAsset(asset) {
      const file = fs.realpathSync(path.join(root, asset));
      if (!file.startsWith(root + path.sep)) throw new Error("Image is outside the skin folder");
      return fs.promises.readFile(file);
    },
  };
}

export const skinsLocalPlugin: PluginManifest<typeof settingsSchema> = definePlugin({
  id: "skins-local",
  name: en.name,
  description: en.description,
  version: "0.1.0",
  author: "Mira",
  builtin: true,
  defaultEnabled: false,
  extensionPoints: [UI_SKIN_CONTRIBUTION_POINT, COMMAND_CONTRIBUTION_POINT],
  readme: pluginReadme,
  locales: { en, "zh-CN": { ...zhCN, readme: pluginReadmeZh } },
  api: "^1",
  settings: settingsSchema,
  apply(ctx) {
    const skinsDir = path.join(
      process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira"),
      "skins",
    );
    let removers: (() => void)[] = [];

    const reload = () => {
      for (const remove of removers) remove();
      removers = [];
      const names = fs.existsSync(skinsDir) ? fs.readdirSync(skinsDir).sort() : [];
      for (const name of names) {
        const dir = path.join(skinsDir, name);
        if (!fs.existsSync(path.join(dir, "skin.json"))) continue;
        try {
          removers.push(ctx.contribute(UI_SKIN_CONTRIBUTION_POINT, readSkin(dir)));
        } catch (err) {
          console.warn(`[skins-local] Skipped "${name}":`, (err as Error).message);
        }
      }
      return { folder: skinsDir, found: removers.length };
    };

    const commands: CommandDefinition[] = [
      {
        id: "skin.reload",
        domain: "skin",
        action: "reload",
        kind: "command",
        description: "Read the skins folder again after adding, changing or deleting a skin",
        inputSchema: { type: "object", properties: {} },
        handler: reload,
      },
      {
        id: "skin.create",
        domain: "skin",
        action: "create",
        kind: "command",
        description: "Create a starter skin in the skins folder",
        positionalArgs: ["id"],
        inputSchema: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string", description: "Skin ID, such as alice.forest" } },
        },
        handler: ({ id }) => {
          if (!isSkinId(id)) throw new Error('The ID must look like "alice.forest" in lowercase');
          const dir = path.join(skinsDir, id);
          if (fs.existsSync(dir)) throw new Error(`"${id}" already exists`);
          const manifest: SkinManifest = {
            schema: 1,
            id,
            name: id,
            extends: "sage",
            colors: {
              light: { brand: "#2f7a4f", "brand-fg": "#ffffff" },
              dark: { brand: "#6fcf97", "brand-fg": "#0c1510" },
            },
          };
          fs.mkdirSync(path.join(dir, "assets"), { recursive: true });
          fs.writeFileSync(path.join(dir, "skin.json"), `${JSON.stringify(manifest, null, 2)}\n`);
          reload();
          return { id, folder: dir };
        },
      },
    ];
    for (const command of commands) ctx.contribute(COMMAND_CONTRIBUTION_POINT, command);
    reload();
  },
});
