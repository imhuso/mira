import type { SkinAsset, SkinManifest, UiClient } from "@mira/ui-api";
import { create } from "zustand";
import { setActiveSkinPalette } from "../lib/skins.ts";
import { applyThemeToDocument, useSettingsStore } from "./settings-store.ts";

let coreClientGetter: (() => UiClient) | null = null;

export function setSkinCoreClientGetter(getter: () => UiClient): void {
  coreClientGetter = getter;
}

interface SkinState {
  readonly loaded: boolean;
  readonly skins: readonly SkinManifest[];
  /** Loaded images of the selected skin, by path. */
  readonly images: Readonly<Record<string, string>>;
  /** The bottom edge of the message list, where the message box figure stands. */
  readonly figureSlot: HTMLElement | null;
  setFigureSlot: (slot: HTMLElement | null) => void;
  fetchSkins: () => Promise<void>;
}

/** Discard answers that arrive after a newer request. */
let listRequest = 0;
let imageRequest = 0;
/** The skin whose images are in the store. */
let imagesOf: string | undefined;

function imagePaths(skin: SkinManifest): Set<string> {
  const paths = new Set<string>();
  const slots = skin.slots ?? {};
  for (const background of [slots["window.background"], slots["sidebar.background"]]) {
    if (background?.light) paths.add(background.light);
    if (background?.dark) paths.add(background.dark);
  }
  for (const figure of [slots["composer.figure"], slots["home.figure"]]) {
    for (const animation of Object.values(figure?.states ?? {})) paths.add(animation.image);
  }
  return paths;
}

export const useSkinStore = create<SkinState>((set) => ({
  loaded: false,
  skins: [],
  images: {},
  figureSlot: null,
  setFigureSlot: (figureSlot) => set({ figureSlot }),

  async fetchSkins() {
    if (!coreClientGetter) return;
    const current = ++listRequest;
    try {
      const list = await coreClientGetter().query<
        Record<string, never>,
        { readonly skin?: SkinManifest }[]
      >({ name: "theme.list", params: {} });
      if (current !== listRequest || !Array.isArray(list)) return;
      set({ loaded: true, skins: list.flatMap((item) => (item.skin ? [item.skin] : [])) });
      await activateSkin();
    } catch {
      // Core is restarting; the list is fetched again on reconnect.
    }
  },
}));

export function findActiveSkin(
  skins: readonly SkinManifest[],
  colorTheme: string,
): SkinManifest | undefined {
  return skins.find((skin) => skin.id === colorTheme);
}

/** Applies the selected skin's colors at once, then loads its images. */
async function activateSkin(): Promise<void> {
  const current = ++imageRequest;
  const { theme, colorTheme } = useSettingsStore.getState();
  const skin = findActiveSkin(useSkinStore.getState().skins, colorTheme);
  setActiveSkinPalette(skin);
  applyThemeToDocument(theme, colorTheme);
  // Refetching the same skin keeps its images on screen until the new ones arrive.
  if (skin?.id !== imagesOf) useSkinStore.setState({ images: {} });
  imagesOf = skin?.id;
  if (!skin || !coreClientGetter) return;

  const client = coreClientGetter();
  await Promise.all(
    [...imagePaths(skin)].map(async (path) => {
      try {
        const { dataUrl } = await client.query<{ id: string; path: string }, SkinAsset>({
          name: "theme.asset",
          params: { id: skin.id, path },
        });
        if (current !== imageRequest) return;
        useSkinStore.setState((s) => ({ images: { ...s.images, [path]: dataUrl } }));
      } catch (err) {
        console.warn(`[skins] Could not load "${path}":`, err);
      }
    }),
  );
}

useSettingsStore.subscribe((state, previous) => {
  // Until the list is known, the cached colors stay.
  if (state.colorTheme !== previous.colorTheme && useSkinStore.getState().loaded) {
    void activateSkin();
  }
});
