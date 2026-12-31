import * as fs from "node:fs";
import { definePlugin, type PluginManifest } from "@mira/kernel";
import {
  UI_SKIN_CONTRIBUTION_POINT,
  type SkinAnimation,
  type SkinContribution,
  type SkinFigure,
  type SkinFigureState,
  type SkinManifest,
} from "@mira/ui-api";
import { z } from "zod";
import commandImage from "../assets/command.webp" with { type: "file" };
import doneImage from "../assets/done.webp" with { type: "file" };
import editingImage from "../assets/editing.webp" with { type: "file" };
import errorImage from "../assets/error.webp" with { type: "file" };
import greetImage from "../assets/greet.webp" with { type: "file" };
import hoverImage from "../assets/hover.webp" with { type: "file" };
import idleImage from "../assets/idle.webp" with { type: "file" };
import pokeImage from "../assets/poke.webp" with { type: "file" };
import readingImage from "../assets/reading.webp" with { type: "file" };
import runningImage from "../assets/running.webp" with { type: "file" };
import sidebarDark from "../assets/sidebar-dark.webp" with { type: "file" };
import sidebarLight from "../assets/sidebar-light.webp" with { type: "file" };
import sleepingImage from "../assets/sleeping.webp" with { type: "file" };
import thinkingImage from "../assets/thinking.webp" with { type: "file" };
import typingImage from "../assets/typing.webp" with { type: "file" };
import waitingImage from "../assets/waiting.webp" with { type: "file" };
import windowDark from "../assets/window-dark.webp" with { type: "file" };
import windowLight from "../assets/window-light.webp" with { type: "file" };
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";
import pluginReadme from "../README.md" with { type: "text" };
import pluginReadmeZh from "../README.zh-CN.md" with { type: "text" };

const settingsSchema = z.object({});

/** Paths as the manifest names them, and where the files are. */
const IMAGES: Readonly<Record<string, string>> = {
  "assets/command.webp": commandImage,
  "assets/done.webp": doneImage,
  "assets/editing.webp": editingImage,
  "assets/error.webp": errorImage,
  "assets/greet.webp": greetImage,
  "assets/hover.webp": hoverImage,
  "assets/idle.webp": idleImage,
  "assets/poke.webp": pokeImage,
  "assets/reading.webp": readingImage,
  "assets/running.webp": runningImage,
  "assets/sidebar-dark.webp": sidebarDark,
  "assets/sidebar-light.webp": sidebarLight,
  "assets/sleeping.webp": sleepingImage,
  "assets/thinking.webp": thinkingImage,
  "assets/typing.webp": typingImage,
  "assets/waiting.webp": waitingImage,
  "assets/window-dark.webp": windowDark,
  "assets/window-light.webp": windowLight,
};

/** Frames and frames per second of each strip, as drawn by `art/generate.ts`. */
const TIMING: Readonly<Record<SkinFigureState, readonly [number, number]>> = {
  idle: [12, 8],
  running: [8, 12],
  waiting: [10, 8],
  done: [12, 12],
  error: [8, 8],
  thinking: [12, 10],
  reading: [10, 8],
  editing: [10, 10],
  command: [10, 8],
  typing: [8, 10],
  sleeping: [12, 5],
  hover: [8, 10],
  poke: [8, 14],
  greet: [14, 10],
};

const states = Object.fromEntries(
  Object.entries(TIMING).map(([state, [frames, fps]]) => [
    state,
    { image: `assets/${state}.webp`, frames, fps } satisfies SkinAnimation,
  ]),
) as SkinFigure["states"];

export const STARLET: SkinManifest = {
  schema: 1,
  id: "mira.starlet",
  name: { en: "Starlet", zh: "小星星" },
  description: {
    en: "Mira's little star keeps you company while it works",
    zh: "Mira 的小星星陪你一起干活",
  },
  author: "Mira",
  extends: "paper",
  colors: {
    light: {
      bg: "#fbf7f2",
      "bg-sidebar": "#f4ede5",
      "surface-raised": "#fffdfa",
      "user-bubble": "#f3e6dc",
      fg: "#2a211e",
      "fg-muted": "#6b5a53",
      brand: "#b4512e",
      "brand-fg": "#ffffff",
      "send-bg": "#b4512e",
      "send-fg": "#ffffff",
    },
    dark: {
      bg: "#17161d",
      "bg-sidebar": "#121117",
      "surface-raised": "#23212a",
      "user-bubble": "#332830",
      fg: "#f1ebe6",
      "fg-muted": "#b0a4a0",
      brand: "#f09c78",
      "brand-fg": "#2a130b",
      "send-bg": "#f09c78",
      "send-fg": "#2a130b",
    },
  },
  slots: {
    "window.background": {
      light: "assets/window-light.webp",
      dark: "assets/window-dark.webp",
      fit: "cover",
      dim: 0.35,
    },
    "sidebar.background": {
      light: "assets/sidebar-light.webp",
      dark: "assets/sidebar-dark.webp",
      fit: "cover",
      dim: 0.4,
    },
    // Only `running` moves along the message box; the other work states act where they are.
    "composer.figure": {
      width: 80,
      height: 72,
      states: { ...states, running: { ...states.running!, roam: true } },
    },
    "home.figure": { width: 200, height: 180, states },
  },
};

export const starletSkin: SkinContribution = {
  manifest: STARLET,
  readAsset(asset) {
    const file = IMAGES[asset];
    if (!file) throw new Error(`No image "${asset}" in this skin`);
    return fs.promises.readFile(file);
  },
};

export const skinMiraPlugin: PluginManifest<typeof settingsSchema> = definePlugin({
  id: "skin-mira",
  name: en.name,
  description: en.description,
  version: "0.1.0",
  author: "Mira",
  builtin: true,
  extensionPoints: [UI_SKIN_CONTRIBUTION_POINT],
  readme: pluginReadme,
  locales: { en, "zh-CN": { ...zhCN, readme: pluginReadmeZh } },
  api: "^1",
  settings: settingsSchema,
  apply(ctx) {
    ctx.contribute(UI_SKIN_CONTRIBUTION_POINT, starletSkin);
  },
});
