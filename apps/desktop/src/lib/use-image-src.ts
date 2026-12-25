import { useEffect, useState } from "react";
import { getCachedImageSrc, loadImageSrc } from "./attachment-client.ts";

export interface ImageSrcState {
  readonly src?: string;
  readonly missing: boolean;
}

/** Preview source for a local image: inline data first, then the cache, then `attachment.read`. */
export function useImageSrc(
  path?: string,
  cwd?: string,
  inlineSrc?: string,
  expectedSize?: number,
): ImageSrcState {
  const key = `${cwd ?? ""}\n${path ?? ""}\n${expectedSize ?? ""}`;
  const [loaded, setLoaded] = useState<ImageSrcState & { readonly key: string }>();
  const cached = !inlineSrc && path ? getCachedImageSrc(path, cwd, expectedSize) : undefined;
  const settled = Boolean(inlineSrc) || !path || cached !== undefined;

  useEffect(() => {
    if (settled || !path) return;
    let cancelled = false;
    void loadImageSrc(path, cwd, expectedSize).then((res) => {
      if (cancelled) return;
      setLoaded(
        res.status === "ready" && res.src
          ? { key, src: res.src, missing: false }
          : { key, missing: true },
      );
    });
    return () => {
      cancelled = true;
    };
  }, [settled, key, path, cwd, expectedSize]);

  if (inlineSrc) return { src: inlineSrc, missing: false };
  if (!path) return { missing: true };
  if (cached) {
    return cached.status === "ready" && cached.src
      ? { src: cached.src, missing: false }
      : { missing: true };
  }
  return loaded?.key === key ? loaded : { missing: false };
}
