/**
 * Copies text to the system clipboard. The phone loads the app from the Mac over plain
 * HTTP, where browsers hide `navigator.clipboard`, so this falls back to a copy command.
 * Call it directly from the user's tap: the fallback only works inside that gesture.
 */
export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Permission refused: try the copy command.
    }
  }
  if (!copyWithCommand(text)) throw new Error("Copy failed");
}

function copyWithCommand(text: string): boolean {
  const selection = document.getSelection();
  if (!selection) return false;
  const previous = Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i));

  // A selected element, not a focused input: focus traps in dialogs would steal focus back.
  const holder = document.createElement("span");
  holder.textContent = text || " ";
  holder.style.cssText =
    "position:fixed;top:0;left:0;clip-path:inset(50%);white-space:pre;user-select:text;-webkit-user-select:text";
  const onCopy = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    event.clipboardData.setData("text/plain", text);
  };
  document.body.append(holder);
  window.addEventListener("copy", onCopy, true);
  try {
    const range = document.createRange();
    range.selectNodeContents(holder);
    selection.removeAllRanges();
    selection.addRange(range);
    return document.execCommand("copy");
  } finally {
    window.removeEventListener("copy", onCopy, true);
    selection.removeAllRanges();
    for (const range of previous) selection.addRange(range);
    holder.remove();
  }
}
