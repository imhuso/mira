// @vitest-environment jsdom
import type { SkinManifest, UiClient } from "@mira/ui-api";
import { beforeEach, expect, it } from "vitest";
import { useSettingsStore } from "../src/store/settings-store.ts";
import { setSkinCoreClientGetter, useSkinStore } from "../src/store/skin-store.ts";

const skin: SkinManifest = {
  schema: 1,
  id: "test.forest",
  name: "Forest",
  extends: "sage",
  colors: { light: { brand: "#2f7a4f", "brand-fg": "#ffffff" } },
  slots: { "window.background": { light: "a.png" } },
};
let available: { skin?: SkinManifest }[];
const root = document.documentElement;

beforeEach(() => {
  available = [{}, { skin }];
  setSkinCoreClientGetter(
    () =>
      ({
        query: async ({ name }: { name: string }) =>
          name === "theme.list" ? available : { dataUrl: "data:image/png;base64,AA==" },
      }) as unknown as UiClient,
  );
  useSettingsStore.getState().resetSettings();
});

it("lays skin colors over the base theme and removes them again", async () => {
  await useSkinStore.getState().fetchSkins();
  useSettingsStore.getState().updateSettings({ theme: "light", colorTheme: "test.forest" });
  expect(root.dataset.theme).toBe("sage");
  expect(root.style.getPropertyValue("--brand")).toBe("#2f7a4f");
  await expect.poll(() => useSkinStore.getState().images["a.png"]).toMatch(/^data:/);

  useSettingsStore.getState().updateSettings({ theme: "dark" });
  expect(root.style.getPropertyValue("--brand")).toBe("");

  useSettingsStore.getState().updateSettings({ theme: "light", colorTheme: "nord" });
  expect(root.dataset.theme).toBe("nord");
  expect(root.dataset.skin).toBeUndefined();
  expect(root.style.getPropertyValue("--brand")).toBe("");
});

it("falls back while the plugin is off and keeps the choice", async () => {
  await useSkinStore.getState().fetchSkins();
  useSettingsStore.getState().updateSettings({ theme: "light", colorTheme: "test.forest" });
  available = [{}];
  await useSkinStore.getState().fetchSkins();
  expect(root.dataset.theme).toBe("graphite");
  expect(useSettingsStore.getState().colorTheme).toBe("test.forest");
  available = [{ skin }];
  await useSkinStore.getState().fetchSkins();
  expect(root.dataset.theme).toBe("sage");
});
