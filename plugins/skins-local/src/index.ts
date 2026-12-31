import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { definePlugin, type PluginManifest } from "@mira/kernel";
import {
  COMMAND_CONTRIBUTION_POINT,
  isSkinId,
  UI_SKIN_CONTRIBUTION_POINT,
  type CommandDefinition,
  type SkinAnimation,
  type SkinContribution,
  type SkinManifest,
} from "@mira/ui-api";
import { parse as parseJsonc, printParseErrorCode, type ParseError } from "jsonc-parser";
import { z } from "zod";
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";
import pluginReadme from "../README.md" with { type: "text" };
import pluginReadmeZh from "../README.zh-CN.md" with { type: "text" };

const settingsSchema = z.object({});

/** `JSON.parse`, but the error says where in the file the mistake is. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (err) {
    const errors: ParseError[] = [];
    parseJsonc(text, errors, { disallowComments: true });
    const [first] = errors;
    if (!first) throw err;
    const lines = text.slice(0, first.offset).split("\n");
    const what = printParseErrorCode(first.error).replace(/\B[A-Z]/g, " $&").toLowerCase();
    throw new Error(`line ${lines.length}, column ${lines.at(-1)!.length + 1}: ${what}`);
  }
}

function readSkin(dir: string): SkinContribution {
  const root = fs.realpathSync(dir);
  return {
    manifest: parseJson(fs.readFileSync(path.join(root, "skin.json"), "utf8")),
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

    const copySkin = async (from: string, id: SkinManifest["id"], dir: string) => {
      const source = ctx
        .contributions<SkinContribution>(UI_SKIN_CONTRIBUTION_POINT)
        .find((item) => (item.manifest as { id?: unknown } | null)?.id === from);
      if (source?.problem !== undefined) throw new Error(`"${from}": ${source.problem}`);
      if (!source) throw new Error(`No skin with the ID "${from}"; "mira theme list" shows them`);
      const manifest = source.manifest as SkinManifest;
      const images = new Set<string>();
      for (const slot of Object.values(manifest.slots ?? {})) {
        if ("states" in slot) {
          for (const { image } of Object.values(slot.states) as SkinAnimation[]) images.add(image);
        } else {
          for (const image of [slot.light, slot.dark]) if (image) images.add(image);
        }
      }
      // Everything is read before anything is written, so a broken source leaves no half skin.
      const files = await Promise.all(
        [...images].map(async (image) => {
          const target = path.resolve(dir, image);
          if (!target.startsWith(dir + path.sep)) {
            throw new Error(`"${image}" points outside the skin folder`);
          }
          return { target, bytes: await source.readAsset(image) };
        }),
      );
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      // Fails when the folder appeared in the meantime, instead of writing into it.
      fs.mkdirSync(dir);
      for (const { target, bytes } of files) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, bytes);
      }
      const copy: SkinManifest = { ...manifest, id, name: id };
      fs.writeFileSync(path.join(dir, "skin.json"), `${JSON.stringify(copy, null, 2)}\n`);
    };

    const reload = () => {
      for (const remove of removers) remove();
      removers = [];
      const names = fs.existsSync(skinsDir) ? fs.readdirSync(skinsDir).sort() : [];
      const problems: { skin: string; problem: string }[] = [];
      let found = 0;
      for (const name of names) {
        const dir = path.join(skinsDir, name);
        if (!fs.existsSync(path.join(dir, "skin.json"))) continue;
        try {
          removers.push(ctx.contribute(UI_SKIN_CONTRIBUTION_POINT, readSkin(dir)));
          found++;
        } catch (err) {
          const problem = `skin.json cannot be read: ${(err as Error).message}`;
          problems.push({ skin: name, problem });
          console.warn(`[skins-local] Skipped "${name}":`, problem);
          // The folder name stands in for the ID, so that "skin check" finds it.
          removers.push(
            ctx.contribute(UI_SKIN_CONTRIBUTION_POINT, {
              manifest: { id: name },
              problem,
              readAsset: () => Promise.reject(new Error(problem)),
            }),
          );
        }
      }
      return { folder: skinsDir, found, problems };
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
        description: "Create a starter skin in the skins folder, or a copy of another skin",
        positionalArgs: ["id"],
        inputSchema: {
          type: "object",
          required: ["id"],
          properties: {
            id: { type: "string", description: "Skin ID, such as alice.forest" },
            from: { type: "string", description: "Skin to copy, with its colors and images" },
          },
        },
        handler: async ({ id, from }) => {
          if (!isSkinId(id)) throw new Error('The ID must look like "alice.forest" in lowercase');
          const dir = path.join(skinsDir, id);
          if (fs.existsSync(dir)) throw new Error(`"${id}" already exists`);
          if (from !== undefined) {
            if (!isSkinId(from)) throw new Error('--from must be a skin ID, like "mira.starlet"');
            await copySkin(from, id, dir);
            reload();
            return { id, folder: dir };
          }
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
