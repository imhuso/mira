import type { UserAttachment } from "@mira/runtime-api";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "../src/i18n/index.ts";
import { MessageBody } from "../src/components/MessageStream.tsx";
import { TooltipProvider } from "../src/components/ui/tooltip.tsx";
import {
  extractPastedImagePathCandidates,
  seedImagePreviewCache,
} from "../src/lib/attachment-client.ts";
import {
  resetSessionStore,
  useSessionStore,
} from "../src/store/session-store.ts";

describe("image path detection & chat UI rendering", () => {
  beforeEach(() => {
    resetSessionStore();
  });

  it("extracts valid pasted local image path candidates and ignores normal text or remote URLs", () => {
    expect(
      extractPastedImagePathCandidates("/Users/alice/Desktop/shot.png"),
    ).toEqual(["/Users/alice/Desktop/shot.png"]);

    expect(
      extractPastedImagePathCandidates("'/Users/alice/Desktop/My Shot (1).png'"),
    ).toEqual(["'/Users/alice/Desktop/My Shot (1).png'"]);

    expect(
      extractPastedImagePathCandidates(
        "/Users/alice/Desktop/My\\ Screenshot.webp\n~/Downloads/icon.svg",
      ),
    ).toEqual([
      "/Users/alice/Desktop/My\\ Screenshot.webp",
      "~/Downloads/icon.svg",
    ]);

    expect(
      extractPastedImagePathCandidates(
        "file:///Users/alice/Desktop/%E6%88%AA%E5%B1%8F.jpg",
      ),
    ).toEqual(["file:///Users/alice/Desktop/%E6%88%AA%E5%B1%8F.jpg"]);

    expect(
      extractPastedImagePathCandidates("temp/picker-shadow/shadow-open.webp"),
    ).toEqual(["temp/picker-shadow/shadow-open.webp"]);

    expect(
      extractPastedImagePathCandidates("![shot](/Users/alice/shot.png)"),
    ).toEqual(["![shot](/Users/alice/shot.png)"]);

    // Rejects remote URLs, prose sentences, and non-image paths
    expect(
      extractPastedImagePathCandidates("https://example.com/banner.png"),
    ).toBeNull();
    expect(
      extractPastedImagePathCandidates("Please check this screenshot.png"),
    ).toBeNull();
    expect(
      extractPastedImagePathCandidates("/Users/alice/Workspace/mira/README.md"),
    ).toBeNull();
  });

  it("renders image-only user messages as clean image cards without an empty text bubble, and renders image + text together", () => {
    seedImagePreviewCache(
      "/tmp/demo-shot.png",
      "data:image/png;base64,iVBORw0KGgo=",
      { name: "demo-shot.png", mimeType: "image/png", size: 2048 },
    );

    const imageOnlyHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(MessageBody, {
          message: {
            id: "u-img-only",
            role: "user",
            text: "",
            attachments: [
              {
                type: "image",
                path: "/tmp/demo-shot.png",
                name: "demo-shot.png",
                mimeType: "image/png",
                size: 2048,
              },
            ],
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "done",
            timestamp: 1000,
          },
          textSizeClass: "text-[14px]",
        }),
      ),
    );

    expect(imageOnlyHtml).toContain("<img");
    expect(imageOnlyHtml).toContain('alt="demo-shot.png"');
    expect(imageOnlyHtml).not.toContain("--user-bubble");

    const imageAndTextHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(MessageBody, {
          message: {
            id: "u-img-text",
            role: "user",
            text: "帮我照着这张设计稿改布局",
            attachments: [
              {
                type: "image",
                path: "/tmp/demo-shot.png",
                name: "demo-shot.png",
                mimeType: "image/png",
              },
            ],
            thinking: "",
            toolCalls: [],
            changedFiles: [],
            status: "done",
            timestamp: 1001,
          },
          textSizeClass: "text-[14px]",
        }),
      ),
    );

    expect(imageAndTextHtml).toContain("<img");
    expect(imageAndTextHtml).toContain("帮我照着这张设计稿改布局");
    expect(imageAndTextHtml).toContain("--user-bubble");
  });

  it("allows image-only sendPrompt and hands image attachments back on draft rollback", async () => {
    const originalCreate = useSessionStore.getState().createSession;
    let resolveCreate!: (val: null) => void;
    const createSession = vi.fn(
      () =>
        new Promise<null>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    useSessionStore.setState({ createSession });

    try {
      const att: UserAttachment = {
        type: "image",
        path: "/tmp/pasted-1.png",
        name: "pasted-1.png",
        mimeType: "image/png",
        size: 1024,
      };

      const sendPromise = useSessionStore
        .getState()
        .sendPrompt("", undefined, "/Users/me/mira", [att]);

      const draftId = useSessionStore.getState().activeSessionId!;
      expect(draftId).toBeTruthy();
      expect(useSessionStore.getState().sessionTitles[draftId]).toBe(
        "pasted-1.png",
      );
      const msgs = useSessionStore.getState().messagesBySession[draftId] ?? [];
      expect(msgs[0]?.attachments).toEqual([att]);

      // Rollback draft turn -> hands back both text ("") and image attachment for the composer
      const res = await useSessionStore
        .getState()
        .rollbackToMessage(draftId, msgs[0]!.id);
      expect(res?.promptText).toBe("");
      expect(res?.attachments).toEqual([att]);

      resolveCreate(null);
      await sendPromise;
    } finally {
      useSessionStore.setState({ createSession: originalCreate });
    }
  });
});
