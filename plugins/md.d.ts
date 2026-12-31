declare module "*.md" {
  const content: string;
  export default content;
}

/** Imported with `{ type: "file" }`: the path of the file, also inside the compiled Core. */
declare module "*.zst" {
  const path: string;
  export default path;
}

declare module "*.webp" {
  const path: string;
  export default path;
}
