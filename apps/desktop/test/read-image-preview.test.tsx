// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { ToolGroup } from "../src/components/stream/ToolGroup.tsx";
import { ToolDetailView } from "../src/components/stream/ToolDetailView.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import { seedImagePreviewCache } from "../src/lib/attachment-client.ts";
import { extractReadImage } from "../src/lib/tool-display.ts";
import * as sessionStore from "../src/store/session-store.ts";

const sentence = (path: string) => `[${path}] Image file (image/png, 84494 bytes).`;

const imageOutput = (path: string) => ({
  content: [
    { type: "text", text: sentence(path) },
    { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
  ],
});

/** What Core keeps of a large image read: JSON cut in the middle of the image data. */
const storedOutput = (path: string) =>
  `{"content":[{"type":"text","text":${JSON.stringify(sentence(path))}},{"type":"image","data":"iVBOR\n…[truncated 55298 chars]…\nCC","mimeType":"image/png"}]}`;

const renderRead = (path: string, output: unknown, status = "completed", error?: string) =>
  render(
    <TooltipProvider>
      <ToolDetailView
        tool={
          {
            id: path,
            name: "read",
            status,
            input: { path },
            output,
            ...(error ? { error } : {}),
          } as never
        }
      />
    </TooltipProvider>,
  );

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("extractReadImage", () => {
  it("accepts a raster image read, with or without the image block", () => {
    const expected = { path: "/tmp/x.png", mimeType: "image/png", size: 84494 };
    expect(extractReadImage(imageOutput("/tmp/x.png"))).toEqual(expected);
    expect(extractReadImage(sentence("/tmp/x.png"))).toEqual(expected);
  });

  it("accepts the shortened output stored in history", () => {
    for (const path of ["/tmp/x.png", '/tmp/a "b" \\ 图.png']) {
      expect(extractReadImage(storedOutput(path))).toEqual({
        path,
        mimeType: "image/png",
        size: 84494,
      });
    }
  });

  it("ignores text files quoting the sentence, batched reads and SVG", () => {
    const quoted = sentence("/tmp/x.png");
    expect(extractReadImage(`[notes.md#AB12] (1 lines)\n1:ab|${quoted}`)).toBeNull();
    expect(extractReadImage(`${quoted}\n\n[b.ts#AB12] (1 lines)\n1:ab|const b = 1;`)).toBeNull();
    expect(extractReadImage("[a.svg#AB12] (1 lines)\n1:ab|<svg/>")).toBeNull();
  });
});

describe("read image preview", () => {
  it("shows the image with type and size, without code chrome, and opens the lightbox", () => {
    seedImagePreviewCache("/tmp/x.png", "data:image/png;base64,iVBORw0KGgo=", { size: 84494 });
    const opened = vi.fn();
    window.addEventListener("mira:open-image-lightbox", opened);
    const { container } = renderRead("/tmp/x.png", imageOutput("/tmp/x.png"));

    expect(container.textContent).toContain("PNG · 83 KB");
    expect(container.textContent).not.toContain("Image file");
    expect(container.textContent).not.toMatch(/L1|1 line/);
    fireEvent.click(screen.getByRole("button", { name: /Preview image x\.png|查看图片 x\.png/ }));
    expect(opened).toHaveBeenCalledTimes(1);
    window.removeEventListener("mira:open-image-lightbox", opened);
  });

  it("shows a missing state when the file cannot be read", async () => {
    vi.spyOn(sessionStore, "getCoreClient").mockReturnValue({
      query: vi.fn(async () => ({ exists: false, path: "/tmp/gone.png" })),
      listCommands: () => [],
    } as never);
    const { container } = renderRead("/tmp/gone.png", imageOutput("/tmp/gone.png"));

    expect(await screen.findByText(/Image unavailable|图片无法读取/)).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
  });

  it("replaces an image that fails to decode with the missing state", () => {
    seedImagePreviewCache("/tmp/bad.png", "data:image/png;base64,AAAA", { size: 84494 });
    const { container } = renderRead("/tmp/bad.png", imageOutput("/tmp/bad.png"));
    fireEvent.error(container.querySelector("img")!);

    expect(screen.getByText(/Image unavailable|图片无法读取/)).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
  });

  it("keeps text, batched, failed and running reads as before", () => {
    const text = renderRead("notes.md", `[notes.md#AB12] (1 lines)\n1:ab|${sentence("/tmp/x.png")}`);
    expect(text.container.textContent).toContain("Image file");
    expect(text.container.querySelector("img")).toBeNull();
    cleanup();

    const batch = renderRead("a.png;b.ts", `${sentence("a.png")}\n\n[b.ts#AB12] (1 lines)\n1:ab|const b = 1;`);
    expect(batch.container.textContent).toContain("Image file");
    expect(batch.container.textContent).toContain("const b = 1;");
    cleanup();

    const failed = renderRead("/tmp/x.png", undefined, "error", "boom");
    expect(failed.container.textContent).toContain("boom");
    expect(failed.container.querySelector("img")).toBeNull();
    cleanup();

    const running = renderRead("/tmp/x.png", undefined, "running");
    expect(running.container.querySelector("img")).toBeNull();
  });
});

describe("images in a collapsed run of steps", () => {
  const renderGroup = (paths: readonly string[]) => {
    for (const path of paths) {
      seedImagePreviewCache(path, `data:image/png;base64,${btoa(path)}`, { size: 84494 });
    }
    return render(
      <TooltipProvider>
        <ToolGroup
          tools={
            paths.map((path, i) => ({
              id: `r${i}`,
              name: "read",
              status: "done",
              input: { path },
              output: storedOutput(path),
            })) as never
          }
        />
      </TooltipProvider>,
    );
  };

  it("shows each image once without a click and opens them together", () => {
    const opened = vi.fn();
    window.addEventListener("mira:open-image-lightbox", opened);
    const { container } = renderGroup(["/tmp/a.png", "/tmp/b.png", "/tmp/a.png"]);

    expect(container.querySelectorAll("img")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: /(Preview image|查看图片) b\.png/ }));
    const { detail } = opened.mock.calls[0]![0] as CustomEvent;
    expect(detail.index).toBe(1);
    expect(detail.items.map((x: { path: string }) => x.path)).toEqual(["/tmp/a.png", "/tmp/b.png"]);
    window.removeEventListener("mira:open-image-lightbox", opened);
  });

  it("limits the thumbnails and says how many more there are", () => {
    const { container } = renderGroup([1, 2, 3, 4, 5, 6].map((n) => `/tmp/m${n}.png`));

    expect(container.querySelectorAll("img")).toHaveLength(4);
    expect(screen.getByRole("button", { name: /View all 6 images|查看全部 6 张图片/ }).textContent).toBe("+2");
  });
});
