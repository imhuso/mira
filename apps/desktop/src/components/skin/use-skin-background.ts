import type { CSSProperties } from "react";
import { useSettingsStore } from "../../store/settings-store.ts";
import { findActiveSkin, useSkinStore } from "../../store/skin-store.ts";

/** Style for an element with the `skin-background` class, or undefined without an image. */
export function useSkinBackground(
  slot: "window.background" | "sidebar.background",
): CSSProperties | undefined {
  const colorTheme = useSettingsStore((s) => s.colorTheme);
  const background = useSkinStore((s) => findActiveSkin(s.skins, colorTheme)?.slots?.[slot]);
  const light = useSkinStore((s) => (background?.light ? s.images[background.light] : undefined));
  const dark = useSkinStore((s) => (background?.dark ? s.images[background.dark] : undefined));
  if (!background || (!light && !dark)) return undefined;
  return {
    "--skin-light": light ? `url("${light}")` : "none",
    "--skin-dark": dark ? `url("${dark}")` : "none",
    "--skin-dim": `${(background.dim ?? 0.7) * 100}%`,
    "--skin-size": background.fit === "tile" ? "auto" : (background.fit ?? "cover"),
    "--skin-repeat": background.fit === "tile" ? "repeat" : "no-repeat",
  } as CSSProperties;
}
