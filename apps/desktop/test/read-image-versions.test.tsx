// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { ReadImagePreviewCard } from "../src/components/stream/ReadImagePreviewCard.tsx";
import * as sessionStore from "../src/store/session-store.ts";

let disk = { base64: "", size: 0 };
const query = vi.fn(async ({ params }: { params: { path: string } }) => ({
  exists: true,
  path: params.path,
  size: disk.size,
  dataUrl: `data:image/png;base64,${disk.base64}`,
}));

const card = (path: string, size: number, id: string) => (
  <ReadImagePreviewCard key={id} image={{ path, size, mimeType: "image/png" }} displayPath={id} />
);

const sources = (container: HTMLElement) =>
  [...container.querySelectorAll("img")].map((img) => img.getAttribute("src"));

const revoke = vi.fn();

beforeEach(() => {
  query.mockClear();
  revoke.mockClear();
  vi.spyOn(sessionStore, "getCoreClient").mockReturnValue({ query } as never);
  let count = 0;
  URL.createObjectURL = vi.fn(() => `blob:${disk.base64}-${++count}`);
  URL.revokeObjectURL = revoke;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const readOnce = async (path: string, size: number) => {
  const view = render(card(path, size, "first"));
  await waitFor(() => expect(sources(view.container)).toHaveLength(1));
  const [src] = sources(view.container);
  view.unmount();
  return src;
};

describe("read image preview versions", () => {
  it("shows the new image when the same path is re-read after a change", async () => {
    disk = { base64: "AAAA", size: 3 };
    const before = await readOnce("/tmp/changed.png", 3);
    disk = { base64: "BBBBBBBB", size: 6 };
    const after = await readOnce("/tmp/changed.png", 6);

    expect(before).toContain("blob:AAAA");
    expect(after).toContain("blob:BBBBBBBB");
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("serves unchanged content from the cache", async () => {
    disk = { base64: "AAAA", size: 3 };
    const before = await readOnce("/tmp/same.png", 3);
    const after = await readOnce("/tmp/same.png", 3);

    expect(after).toBe(before);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("settles old and new cards together, even when the old size is gone from disk", async () => {
    disk = { base64: "BBBBBBBB", size: 6 };
    const both = () => (
      <>
        {card("/tmp/both.png", 3, "old")}
        {card("/tmp/both.png", 6, "new")}
      </>
    );
    const view = render(both());
    await waitFor(() => expect(sources(view.container)).toHaveLength(2));
    const settled = sources(view.container);
    view.rerender(both());
    view.unmount();
    const remounted = render(both());

    expect(sources(remounted.container)).toEqual(settled);
    expect(query).toHaveBeenCalledTimes(2);
    expect(revoke).not.toHaveBeenCalled();
  });
});
