// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import "../src/i18n/index.ts";
import { ImageLightbox, openImageLightbox } from "../src/components/ImageLightbox.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";

afterEach(cleanup);

it("closes when tapping beside the image, but not on the image", async () => {
  render(
    <TooltipProvider>
      <ImageLightbox />
    </TooltipProvider>,
  );
  act(() => openImageLightbox([{ src: "data:image/png;base64,AAAA", name: "a.png" }]));
  const image = await screen.findByRole("img", { name: "a.png" });

  fireEvent.click(image);
  expect(screen.getByRole("dialog").getAttribute("data-closing")).toBeNull();

  fireEvent.click(image.parentElement!);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});
