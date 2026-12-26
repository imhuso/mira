const STYLE_ATTR = "data-mira-electron-drag-regions";

const ELECTRON_DRAG_REGION_CSS = `
[data-tauri-drag-region]:not([data-tauri-drag-region="false"]) {
  -webkit-app-region: drag;
}

[data-tauri-drag-region] :is(
  button,
  a,
  input,
  textarea,
  select,
  [role="button"],
  [role="tab"],
  [role="menuitem"],
  [role="combobox"],
  [role="link"],
  [role="switch"],
  [role="checkbox"],
  [role="slider"],
  [role="listbox"],
  [contenteditable="true"],
  [data-no-drag]
) {
  -webkit-app-region: no-drag;
}
`.trim();

/**
 * Maps existing `data-tauri-drag-region` attributes to Chromium's
 * `-webkit-app-region: drag` in Electron while keeping interactive descendants
 * clickable (`no-drag`). Tauri leaves this uninjected so native behavior stays intact.
 */
export function ensureElectronDragRegions(
  doc: Document | undefined = typeof document !== "undefined"
    ? document
    : undefined,
): void {
  if (!doc?.head) return;
  if (doc.head.querySelector(`style[${STYLE_ATTR}]`)) return;
  const style = doc.createElement("style");
  style.setAttribute(STYLE_ATTR, "true");
  style.textContent = ELECTRON_DRAG_REGION_CSS;
  doc.head.appendChild(style);
}
