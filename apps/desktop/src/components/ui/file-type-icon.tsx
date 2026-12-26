import { cn } from "../../lib/cn.ts";

export interface FileTypeIconProps {
  readonly path: string;
  readonly isDirectory?: boolean;
  readonly className?: string;
}

export type FileBadgeKind =
  | "folder"
  | "react"
  | "vite"
  | "vue"
  | "svelte"
  | "tailwind"
  | "ts"
  | "js"
  | "css"
  | "json"
  | "md"
  | "rs"
  | "py"
  | "go"
  | "java"
  | "kotlin"
  | "gradle"
  | "swift"
  | "csharp"
  | "php"
  | "ruby"
  | "scala"
  | "dart"
  | "lua"
  | "zig"
  | "elixir"
  | "docker"
  | "git"
  | "pkg"
  | "lock"
  | "make"
  | "graphql"
  | "proto"
  | "prisma"
  | "terraform"
  | "image"
  | "svg"
  | "table"
  | "html"
  | "sh"
  | "sql"
  | "yaml"
  | "c"
  | "doc";

export function classifyFileBadge(
  path: string,
  options?: { readonly isDirectory?: boolean },
): {
  readonly kind: FileBadgeKind;
  readonly colorVar: string;
} {
  const rawClean = path.split(/[?#]/)[0] ?? "";
  if (options?.isDirectory || /\/+$/.test(rawClean.trim())) {
    return { kind: "folder", colorVar: "var(--tone-edit)" };
  }
  const clean = rawClean.toLowerCase();
  const base = (clean.split("/").pop() ?? clean).replace(/:\d+(?:-\d+)?$/, "");

  // 1. Exact & prefix-matched framework / tooling / build files (highest priority)
  if (/^(?:vite|vitest)\.config\.[a-z]+$/.test(base)) {
    return { kind: "vite", colorVar: "var(--tone-mcp)" };
  }
  if (/^tailwind\.config\.[a-z]+$/.test(base)) {
    return { kind: "tailwind", colorVar: "var(--tone-web)" };
  }
  if (
    base === "dockerfile" ||
    base.startsWith("dockerfile.") ||
    base.endsWith(".dockerfile") ||
    /^docker-compose(?:\.[^.]+)?\.ya?ml$/.test(base) ||
    /^compose(?:\.[^.]+)?\.ya?ml$/.test(base) ||
    base === ".dockerignore"
  ) {
    return { kind: "docker", colorVar: "var(--tone-read)" };
  }
  if (
    base === ".gitignore" ||
    base === ".gitattributes" ||
    base === ".gitmodules" ||
    base === ".gitconfig" ||
    base === ".gitkeep"
  ) {
    return { kind: "git", colorVar: "var(--tone-rust)" };
  }
  if (
    base === "cargo.toml" ||
    base === "cargo.lock" ||
    base === "rust-toolchain.toml"
  ) {
    return { kind: "rs", colorVar: "var(--tone-rust)" };
  }
  if (base === "go.mod" || base === "go.sum" || base === "go.work") {
    return { kind: "go", colorVar: "var(--tone-web)" };
  }
  if (/^tsconfig(?:\.[^.]+)?\.json$/.test(base)) {
    return { kind: "ts", colorVar: "var(--tone-read)" };
  }
  if (
    base === "package.json" ||
    base === "composer.json" ||
    base === "deno.json" ||
    base === "deno.jsonc" ||
    base === "jsr.json"
  ) {
    return { kind: "pkg", colorVar: "var(--tone-bash)" };
  }
  if (
    base === "package-lock.json" ||
    base === "pnpm-lock.yaml" ||
    base === "yarn.lock" ||
    base === "bun.lock" ||
    base === "bun.lockb" ||
    base === "poetry.lock" ||
    base === "uv.lock" ||
    base === "gemfile.lock" ||
    base === "composer.lock" ||
    base === "podfile.lock" ||
    /\.lock$/.test(base)
  ) {
    return { kind: "lock", colorVar: "var(--fg-subtle)" };
  }
  if (
    base === "build.gradle" ||
    base === "build.gradle.kts" ||
    base === "settings.gradle" ||
    base === "settings.gradle.kts" ||
    base === "gradle.properties" ||
    base === "gradlew" ||
    base === "gradlew.bat" ||
    /\.gradle$/.test(base)
  ) {
    return { kind: "gradle", colorVar: "var(--tone-web)" };
  }
  if (base === "pom.xml" || base === "mvnw" || base === "mvnw.cmd") {
    return { kind: "java", colorVar: "var(--tone-rust)" };
  }
  if (
    base === "makefile" ||
    base === "gnumakefile" ||
    base === "cmakelists.txt" ||
    base === "justfile" ||
    base === "jenkinsfile" ||
    /\.(?:mk|cmake)$/.test(base)
  ) {
    return { kind: "make", colorVar: "var(--tone-edit)" };
  }
  if (base === "gemfile" || base === "rakefile" || base === "podfile") {
    return { kind: "ruby", colorVar: "var(--tone-rust)" };
  }

  // 2. Extension-based classification
  if (/\.(tsx|jsx)$/.test(base)) {
    return { kind: "react", colorVar: "var(--tone-web)" };
  }
  if (/\.vue$/.test(base)) {
    return { kind: "vue", colorVar: "var(--tone-bash)" };
  }
  if (/\.svelte$/.test(base)) {
    return { kind: "svelte", colorVar: "var(--tone-rust)" };
  }
  if (/\.(ts|mts|cts)$/.test(base)) {
    return { kind: "ts", colorVar: "var(--tone-read)" };
  }
  if (/\.(js|mjs|cjs)$/.test(base)) {
    return { kind: "js", colorVar: "var(--tone-edit)" };
  }
  if (/\.(css|scss|sass|less|styl)$/.test(base)) {
    return { kind: "css", colorVar: "var(--tone-search)" };
  }
  if (/\.(json|jsonc|jsonl|json5)$/.test(base)) {
    return { kind: "json", colorVar: "var(--tone-edit)" };
  }
  if (/\.(md|mdx|markdown)$/.test(base)) {
    return { kind: "md", colorVar: "var(--tone-read)" };
  }
  if (/\.rs$/.test(base)) {
    return { kind: "rs", colorVar: "var(--tone-rust)" };
  }
  if (/\.(py|pyi|pyw|ipynb)$/.test(base)) {
    return { kind: "py", colorVar: "var(--tone-read)" };
  }
  if (/\.go$/.test(base)) {
    return { kind: "go", colorVar: "var(--tone-web)" };
  }
  if (/\.(java|jar|class|jsp|jspx)$/.test(base)) {
    return { kind: "java", colorVar: "var(--tone-rust)" };
  }
  if (/\.(kt|kts)$/.test(base)) {
    return { kind: "kotlin", colorVar: "var(--tone-mcp)" };
  }
  if (/\.swift$/.test(base)) {
    return { kind: "swift", colorVar: "var(--tone-rust)" };
  }
  if (/\.(cs|csx|csproj|sln)$/.test(base)) {
    return { kind: "csharp", colorVar: "var(--tone-mcp)" };
  }
  if (/\.php$/.test(base)) {
    return { kind: "php", colorVar: "var(--tone-mcp)" };
  }
  if (/\.(rb|erb|gemspec)$/.test(base)) {
    return { kind: "ruby", colorVar: "var(--tone-rust)" };
  }
  if (/\.(scala|sc|sbt)$/.test(base)) {
    return { kind: "scala", colorVar: "var(--tone-rust)" };
  }
  if (/\.dart$/.test(base)) {
    return { kind: "dart", colorVar: "var(--tone-web)" };
  }
  if (/\.lua$/.test(base)) {
    return { kind: "lua", colorVar: "var(--tone-read)" };
  }
  if (/\.zig$/.test(base)) {
    return { kind: "zig", colorVar: "var(--tone-edit)" };
  }
  if (/\.(ex|exs|heex)$/.test(base)) {
    return { kind: "elixir", colorVar: "var(--tone-search)" };
  }
  if (/\.(graphql|gql)$/.test(base)) {
    return { kind: "graphql", colorVar: "var(--tone-agent)" };
  }
  if (/\.proto$/.test(base)) {
    return { kind: "proto", colorVar: "var(--tone-web)" };
  }
  if (/\.prisma$/.test(base)) {
    return { kind: "prisma", colorVar: "var(--tone-web)" };
  }
  if (/\.(tf|tfvars|hcl)$/.test(base)) {
    return { kind: "terraform", colorVar: "var(--tone-mcp)" };
  }
  if (/\.svg$/.test(base)) {
    return { kind: "svg", colorVar: "var(--tone-edit)" };
  }
  if (/\.(png|jpe?g|gif|webp|avif|bmp|ico|tiff?)$/.test(base)) {
    return { kind: "image", colorVar: "var(--tone-agent)" };
  }
  if (/\.(csv|tsv|parquet)$/.test(base)) {
    return { kind: "table", colorVar: "var(--tone-bash)" };
  }
  if (/\.(html|htm|xml|xhtml|plist|astro)$/.test(base)) {
    return { kind: "html", colorVar: "var(--tone-rust)" };
  }
  if (/\.(sh|zsh|bash|fish|ps1|psm1|bat|cmd)$/.test(base)) {
    return { kind: "sh", colorVar: "var(--tone-bash)" };
  }
  if (/\.(sql|sqlite|sqlite3|db)$/.test(base)) {
    return { kind: "sql", colorVar: "var(--tone-agent)" };
  }
  if (
    /\.(yaml|yml|toml|ini|env|properties|conf|cfg)$/.test(base) ||
    base.startsWith(".env") ||
    base === ".editorconfig" ||
    base === ".npmrc" ||
    base === ".nvmrc"
  ) {
    return { kind: "yaml", colorVar: "var(--tone-mcp)" };
  }
  if (/\.(c|h|cc|cpp|cxx|hpp|hh|mm|m)$/.test(base)) {
    return { kind: "c", colorVar: "var(--tone-read)" };
  }
  return { kind: "doc", colorVar: "var(--fg-subtle)" };
}

const LANG_TO_ICON_PATH: Readonly<Record<string, string>> = {
  ts: "file.ts",
  typescript: "file.ts",
  mts: "file.mts",
  cts: "file.cts",
  tsx: "file.tsx",
  js: "file.js",
  javascript: "file.js",
  mjs: "file.mjs",
  cjs: "file.cjs",
  jsx: "file.jsx",
  vue: "file.vue",
  svelte: "file.svelte",
  css: "file.css",
  scss: "file.scss",
  sass: "file.sass",
  less: "file.less",
  json: "file.json",
  jsonc: "file.jsonc",
  json5: "file.json5",
  jsonl: "file.jsonl",
  md: "file.md",
  markdown: "file.md",
  mdx: "file.mdx",
  rs: "file.rs",
  rust: "file.rs",
  py: "file.py",
  python: "file.py",
  go: "file.go",
  golang: "file.go",
  java: "file.java",
  kt: "file.kt",
  kotlin: "file.kt",
  gradle: "build.gradle",
  groovy: "build.gradle",
  swift: "file.swift",
  cs: "file.cs",
  csharp: "file.cs",
  "c#": "file.cs",
  php: "file.php",
  rb: "file.rb",
  ruby: "file.rb",
  scala: "file.scala",
  dart: "file.dart",
  lua: "file.lua",
  zig: "file.zig",
  ex: "file.ex",
  exs: "file.exs",
  elixir: "file.ex",
  dockerfile: "Dockerfile",
  docker: "Dockerfile",
  makefile: "Makefile",
  make: "Makefile",
  cmake: "CMakeLists.txt",
  graphql: "file.graphql",
  gql: "file.gql",
  proto: "file.proto",
  protobuf: "file.proto",
  prisma: "schema.prisma",
  tf: "main.tf",
  terraform: "main.tf",
  hcl: "main.hcl",
  html: "file.html",
  htm: "file.html",
  xml: "file.xml",
  svg: "file.svg",
  astro: "file.astro",
  sh: "file.sh",
  bash: "file.sh",
  zsh: "file.zsh",
  fish: "file.fish",
  shell: "file.sh",
  shellscript: "file.sh",
  console: "file.sh",
  terminal: "file.sh",
  ansi: "file.sh",
  powershell: "file.ps1",
  ps1: "file.ps1",
  sql: "file.sql",
  yaml: "file.yaml",
  yml: "file.yml",
  toml: "file.toml",
  ini: "file.ini",
  properties: "file.properties",
  env: ".env",
  dotenv: ".env",
  c: "file.c",
  h: "file.h",
  cpp: "file.cpp",
  "c++": "file.cpp",
  cc: "file.cc",
  hpp: "file.hpp",
  csv: "file.csv",
  tsv: "file.tsv",
  vite: "vite.config.ts",
};

/**
 * Maps a Markdown code fence language token (e.g. `java`, `ts`, `dockerfile`)
 * to a synthetic path for `FileTypeIcon`, or `null` for plain/unknown languages.
 */
export function getFileTypeIconPathForLang(lang: string): string | null {
  const normalized = lang.trim().toLowerCase();
  if (!normalized || normalized === "text" || normalized === "plaintext" || normalized === "txt") {
    return null;
  }
  return LANG_TO_ICON_PATH[normalized] ?? null;
}

/**
 * Precision 16x16 IDE language monogram & symbol icons (VS Code Seti / geometric style).
 * Uses semantic `--tone-*` tokens via `currentColor` so every built-in theme stays cohesive.
 */
export function FileTypeIcon({
  path,
  isDirectory,
  className = "size-3.5 shrink-0",
}: FileTypeIconProps) {
  const { kind, colorVar } = classifyFileBadge(path, { isDirectory });
  const commonProps = {
    viewBox: "0 0 16 16",
    fill: "none",
    "aria-hidden": true as const,
    style: { color: colorVar },
    className: cn("inline-block shrink-0 select-none", className),
  };

  switch (kind) {
    case "folder":
      return (
        <svg {...commonProps}>
          <path
            d="M2.2 4.6C2.2 3.82 2.82 3.2 3.6 3.2H6.15C6.55 3.2 6.93 3.37 7.2 3.67L8.15 4.7H12.4C13.18 4.7 13.8 5.32 13.8 6.1V11.4C13.8 12.18 13.18 12.8 12.4 12.8H3.6C2.82 12.8 2.2 12.18 2.2 11.4V4.6Z"
            fill="currentColor"
            fillOpacity="0.14"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "react":
      return (
        <svg {...commonProps}>
          <circle cx="8" cy="8" r="1.45" fill="currentColor" />
          <ellipse
            cx="8"
            cy="8"
            rx="6.4"
            ry="2.55"
            stroke="currentColor"
            strokeWidth="1.2"
          />
          <ellipse
            cx="8"
            cy="8"
            rx="6.4"
            ry="2.55"
            transform="rotate(60 8 8)"
            stroke="currentColor"
            strokeWidth="1.2"
          />
          <ellipse
            cx="8"
            cy="8"
            rx="6.4"
            ry="2.55"
            transform="rotate(120 8 8)"
            stroke="currentColor"
            strokeWidth="1.2"
          />
        </svg>
      );

    case "vite":
      return (
        <svg {...commonProps}>
          <path
            d="M2.2 3.2L8 13.6L13.8 3.2L8 5.2L2.2 3.2Z"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
          <path
            d="M8.8 2.2L6.6 7.5H9.1L7.6 11.4"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "vue":
      return (
        <svg {...commonProps}>
          <path
            d="M1.8 3.4L8 13.6L14.2 3.4"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M4.6 3.4L8 9.1L11.4 3.4"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "svelte":
      return (
        <svg {...commonProps}>
          <path
            d="M11.6 4.7C11.1 3.3 9.5 2.6 8 3.2L5.1 4.4C3.8 4.9 3.2 6.3 3.8 7.5C4.2 8.3 5.1 8.8 6 8.8L10 7.2C10.9 7.2 11.8 7.7 12.2 8.5C12.8 9.7 12.2 11.1 10.9 11.6L8 12.8C6.5 13.4 4.9 12.7 4.4 11.3"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "tailwind":
      return (
        <svg {...commonProps}>
          <path
            d="M2.3 7C3 5.1 4.4 4.3 6.2 4.6C7.6 4.8 8.3 6.2 9.7 6.5C11.3 6.8 12.6 6.2 13.7 4.6M2.3 11.4C3 9.5 4.4 8.7 6.2 9C7.6 9.2 8.3 10.6 9.7 10.9C11.3 11.2 12.6 10.6 13.7 9"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      );

    case "ts":
      return (
        <svg {...commonProps}>
          <path
            d="M1.8 4.4H7.4M4.6 4.4V12.2M13.6 5.5C13.1 4.75 12.2 4.35 11.15 4.35C9.75 4.35 8.85 5.05 8.85 6.1C8.85 7.15 9.65 7.6 11.15 8.05C12.75 8.5 13.75 9.05 13.75 10.35C13.75 11.55 12.65 12.35 11.05 12.35C9.8 12.35 8.85 11.9 8.35 11.05"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "js":
      return (
        <svg {...commonProps}>
          <path
            d="M6.4 4.4V10.1C6.4 11.45 5.55 12.25 4.25 12.25C3.35 12.25 2.65 11.85 2.3 11.15M13.6 5.5C13.1 4.75 12.2 4.35 11.15 4.35C9.75 4.35 8.85 5.05 8.85 6.1C8.85 7.15 9.65 7.6 11.15 8.05C12.75 8.5 13.75 9.05 13.75 10.35C13.75 11.55 12.65 12.35 11.05 12.35C9.8 12.35 8.85 11.9 8.35 11.05"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "css":
    case "json":
      return (
        <svg {...commonProps}>
          <path
            d="M5.6 2.8C4.3 2.8 3.7 3.4 3.7 4.55V6.35C3.7 7.2 3.1 7.75 2.1 8C3.1 8.25 3.7 8.8 3.7 9.65V11.45C3.7 12.6 4.3 13.2 5.6 13.2M10.4 2.8C11.7 2.8 12.3 3.4 12.3 4.55V6.35C12.3 7.2 12.9 7.75 13.9 8C12.9 8.25 12.3 8.8 12.3 9.65V11.45C12.3 12.6 11.7 13.2 10.4 13.2"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "md":
      return (
        <svg {...commonProps}>
          <path
            d="M1.75 11.8V4.2L4.75 8.3L7.75 4.2V11.8M12.1 4.2V11.6M12.1 11.6L9.85 9.25M12.1 11.6L14.35 9.25"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "rs":
      return (
        <svg {...commonProps}>
          <circle
            cx="8"
            cy="8"
            r="4.7"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeDasharray="2.1 1.6"
          />
          <path
            d="M6.3 10.1V5.9H8.35C9.25 5.9 9.8 6.35 9.8 7.1C9.8 7.85 9.25 8.25 8.35 8.25H6.3M8.2 8.25L9.9 10.1"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "py":
      return (
        <svg {...commonProps}>
          <path
            d="M2.3 11.9V4.4H5.3C6.65 4.4 7.45 5.15 7.45 6.35C7.45 7.55 6.65 8.3 5.3 8.3H2.3M9.2 4.4L11.55 8.35M13.9 4.4L11.55 8.35V11.9"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "go":
      return (
        <svg {...commonProps}>
          <path
            d="M7.1 6.1C6.55 5.15 5.65 4.65 4.55 4.65C2.85 4.65 1.75 5.95 1.75 8C1.75 10.05 2.85 11.35 4.6 11.35C6.15 11.35 7.15 10.35 7.25 8.5H4.75M11.6 4.65C9.95 4.65 8.9 5.95 8.9 8C8.9 10.05 9.95 11.35 11.6 11.35C13.25 11.35 14.3 10.05 14.3 8C14.3 5.95 13.25 4.65 11.6 4.65Z"
            stroke="currentColor"
            strokeWidth="1.55"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "java":
      return (
        <svg {...commonProps}>
          <path
            d="M3.2 6.8H10.6V10.1C10.6 11.6 9.35 12.8 7.8 12.8H6C4.45 12.8 3.2 11.6 3.2 10.1V6.8Z"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
          <path
            d="M10.6 7.5H12.1C12.95 7.5 13.55 8.1 13.55 8.9C13.55 9.7 12.95 10.3 12.1 10.3H10.6"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
          <path
            d="M5.7 4.7C5.7 3.8 6.4 3.4 6.4 2.5M8.4 4.7C8.4 3.8 9.1 3.4 9.1 2.5"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
          />
        </svg>
      );

    case "kotlin":
      return (
        <svg {...commonProps}>
          <path
            d="M3.2 3.2H12.8L8 8L12.8 12.8H3.2V3.2Z"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinejoin="round"
          />
          <path
            d="M3.2 8.2L8.2 3.2"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
          />
        </svg>
      );

    case "gradle":
      return (
        <svg {...commonProps}>
          <path
            d="M12.2 6.4C11.4 4.6 9.7 3.5 7.6 3.7C4.8 3.9 2.7 6.3 2.9 9.1C3.1 11.6 5.2 13.3 7.8 13.2C10.3 13.1 12.2 11.2 12.5 8.8H8.4"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="9.6" cy="6.6" r="0.95" fill="currentColor" />
        </svg>
      );

    case "swift":
      return (
        <svg {...commonProps}>
          <path
            d="M3.1 11.6C5.6 12.8 9 12.2 11.3 10.2C12.3 10.7 13 11.4 13.4 12.1C13.7 9.6 12.4 6.4 9.6 3.7C10.4 5.5 10.3 7.2 9.4 8.4C7.9 7.3 6.3 5.7 5.2 4.1C6 6.1 7.1 7.5 8.2 8.5C6.5 7.8 4.8 6.8 3.6 5.4C4.7 7.6 6.2 9.1 7.7 9.9C6.2 10.8 4.6 11.2 3.1 11.6Z"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "csharp":
      return (
        <svg {...commonProps}>
          <path
            d="M7.8 5.2C7.2 4.4 6.3 4 5.2 4C3.3 4 2.1 5.5 2.1 8C2.1 10.5 3.3 12 5.2 12C6.3 12 7.2 11.6 7.8 10.8"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          <path
            d="M10.4 5.2L9.7 10.8M12.9 5.2L12.2 10.8M9 6.9H13.8M8.7 9.1H13.5"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </svg>
      );

    case "php":
      return (
        <svg {...commonProps}>
          <ellipse
            cx="8"
            cy="8"
            rx="6.2"
            ry="4.2"
            stroke="currentColor"
            strokeWidth="1.35"
          />
          <path
            d="M5.5 9.8V6.2H7.2C7.95 6.2 8.4 6.6 8.4 7.25C8.4 7.9 7.95 8.3 7.2 8.3H5.5M10 6.2V9.8"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "ruby":
      return (
        <svg {...commonProps}>
          <path
            d="M4.6 3.2H11.4L13.8 6.4L8 13L2.2 6.4L4.6 3.2Z"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
          <path
            d="M2.5 6.4H13.5M8 13L5.8 6.4L8 3.2L10.2 6.4L8 13Z"
            stroke="currentColor"
            strokeWidth="1.15"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "scala":
      return (
        <svg {...commonProps}>
          <path
            d="M4.2 5.2L11.8 3.5V5.9L4.2 7.6V5.2ZM4.2 9.4L11.8 7.7V10.1L4.2 11.8V9.4Z"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "dart":
      return (
        <svg {...commonProps}>
          <path
            d="M3.2 5.5L8.2 2.8L13.2 7.8L10.5 12.8L5.5 12.8L3.2 10.5V5.5Z"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
          <path
            d="M5.5 5.5L11.6 11.6"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </svg>
      );

    case "lua":
      return (
        <svg {...commonProps}>
          <circle cx="7.4" cy="8.6" r="4.5" stroke="currentColor" strokeWidth="1.45" />
          <circle cx="9.2" cy="6.8" r="1.2" fill="currentColor" />
          <circle cx="12.7" cy="3.5" r="1.1" fill="currentColor" />
        </svg>
      );

    case "zig":
      return (
        <svg {...commonProps}>
          <path
            d="M3.2 4.4H12.4L4 11.6H12.8"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "elixir":
      return (
        <svg {...commonProps}>
          <path
            d="M8.1 2.4C6.1 5.1 4.1 7.6 4.1 9.9C4.1 12 5.8 13.6 8 13.6C10.2 13.6 11.9 12 11.9 9.9C11.9 7.5 9.8 5.2 8.1 2.4Z"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "docker":
      return (
        <svg {...commonProps}>
          <rect x="3.2" y="6.2" width="2.2" height="2" rx="0.4" stroke="currentColor" strokeWidth="1.2" />
          <rect x="5.9" y="6.2" width="2.2" height="2" rx="0.4" stroke="currentColor" strokeWidth="1.2" />
          <rect x="8.6" y="6.2" width="2.2" height="2" rx="0.4" stroke="currentColor" strokeWidth="1.2" />
          <rect x="5.9" y="3.7" width="2.2" height="2" rx="0.4" stroke="currentColor" strokeWidth="1.2" />
          <path
            d="M2.2 8.6H12.4C12.7 7.8 13.4 7.4 14 7.4C13.9 9.2 13.1 10.6 11.9 11.4C10.7 12.2 9.1 12.6 7.2 12.6C4.2 12.6 2.2 11 2.2 8.6Z"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "git":
      return (
        <svg {...commonProps}>
          <circle cx="5" cy="4.2" r="1.5" stroke="currentColor" strokeWidth="1.4" />
          <circle cx="5" cy="11.8" r="1.5" stroke="currentColor" strokeWidth="1.4" />
          <circle cx="11.2" cy="6.6" r="1.5" stroke="currentColor" strokeWidth="1.4" />
          <path
            d="M5 5.7V10.3M5 10.3C5 8.5 11.2 9.2 11.2 8.1"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </svg>
      );

    case "pkg":
      return (
        <svg {...commonProps}>
          <path
            d="M8 2.4L13 5.1V10.9L8 13.6L3 10.9V5.1L8 2.4Z"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
          <path
            d="M3.2 5.2L8 7.8L12.8 5.2M8 7.8V13.4"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "lock":
      return (
        <svg {...commonProps}>
          <rect
            x="3.6"
            y="7.1"
            width="8.8"
            height="6.2"
            rx="1.6"
            stroke="currentColor"
            strokeWidth="1.4"
          />
          <path
            d="M5.5 7.1V5.3C5.5 3.9 6.6 2.8 8 2.8C9.4 2.8 10.5 3.9 10.5 5.3V7.1"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </svg>
      );

    case "make":
      return (
        <svg {...commonProps}>
          <circle cx="8" cy="8" r="2.2" stroke="currentColor" strokeWidth="1.4" />
          <path
            d="M8 2.5V4M8 12V13.5M2.5 8H4M12 8H13.5M4.1 4.1L5.2 5.2M10.8 10.8L11.9 11.9M11.9 4.1L10.8 5.2M5.2 10.8L4.1 11.9"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </svg>
      );

    case "graphql":
      return (
        <svg {...commonProps}>
          <path
            d="M8 2.6L12.7 5.3V10.7L8 13.4L3.3 10.7V5.3L8 2.6Z"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinejoin="round"
          />
          <path
            d="M8 2.6L12.7 10.7H3.3L8 2.6Z"
            stroke="currentColor"
            strokeWidth="1.1"
            strokeLinejoin="round"
          />
          <circle cx="8" cy="2.6" r="1" fill="currentColor" />
          <circle cx="12.7" cy="5.3" r="1" fill="currentColor" />
          <circle cx="12.7" cy="10.7" r="1" fill="currentColor" />
          <circle cx="8" cy="13.4" r="1" fill="currentColor" />
          <circle cx="3.3" cy="10.7" r="1" fill="currentColor" />
          <circle cx="3.3" cy="5.3" r="1" fill="currentColor" />
        </svg>
      );

    case "proto":
      return (
        <svg {...commonProps}>
          <rect x="2.5" y="3.2" width="11" height="9.6" rx="2" stroke="currentColor" strokeWidth="1.35" />
          <path
            d="M5.4 6.2H10.6M5.4 9.8H9.2M10.6 6.2L9.4 5M10.6 6.2L9.4 7.4"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "prisma":
      return (
        <svg {...commonProps}>
          <path
            d="M7.6 2.5L12.6 11.4L6.8 13.4L3.4 10.7L7.6 2.5Z"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
          <path
            d="M7.6 2.7L6.8 13.2"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="round"
          />
        </svg>
      );

    case "terraform":
      return (
        <svg {...commonProps}>
          <path
            d="M2.6 3.5L6.4 5.7V9.8L2.6 7.6V3.5ZM7.2 5.9L11 8.1V12.2L7.2 10V5.9ZM11.7 5.6L13.6 4.5V8.6L11.7 9.7V5.6Z"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "image":
      return (
        <svg {...commonProps}>
          <rect x="2.5" y="3" width="11" height="10" rx="2" stroke="currentColor" strokeWidth="1.35" />
          <circle cx="5.8" cy="6.2" r="1.1" fill="currentColor" />
          <path
            d="M3.2 11.5L6.3 8.4L8.6 10.6L10.4 8.9L12.8 11.5"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "svg":
      return (
        <svg {...commonProps}>
          <circle cx="4.2" cy="11.6" r="1.4" stroke="currentColor" strokeWidth="1.3" />
          <circle cx="11.8" cy="4.4" r="1.4" stroke="currentColor" strokeWidth="1.3" />
          <path
            d="M5.2 10.6C6.4 7.4 9.6 8.6 10.8 5.4"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
          <path
            d="M4.2 4.4H7.2M8.8 11.6H11.8"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="round"
          />
        </svg>
      );

    case "table":
      return (
        <svg {...commonProps}>
          <rect x="2.5" y="3" width="11" height="10" rx="1.8" stroke="currentColor" strokeWidth="1.35" />
          <path
            d="M2.5 6.4H13.5M2.5 9.7H13.5M6.6 3V13"
            stroke="currentColor"
            strokeWidth="1.2"
          />
        </svg>
      );

    case "html":
      return (
        <svg {...commonProps}>
          <path
            d="M5.2 4.5L1.9 8L5.2 11.5M10.8 4.5L14.1 8L10.8 11.5M9.1 3.4L6.9 12.6"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "sh":
      return (
        <svg {...commonProps}>
          <path
            d="M2.5 4.7L6.5 8L2.5 11.3M7.8 11.5H13.5"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );

    case "sql":
      return (
        <svg {...commonProps}>
          <ellipse
            cx="8"
            cy="4.2"
            rx="4.8"
            ry="1.8"
            stroke="currentColor"
            strokeWidth="1.4"
          />
          <path
            d="M3.2 4.2V11.8C3.2 12.8 5.35 13.6 8 13.6C10.65 13.6 12.8 12.8 12.8 11.8V4.2M3.2 8C3.2 9 5.35 9.8 8 9.8C10.65 9.8 12.8 9 12.8 8"
            stroke="currentColor"
            strokeWidth="1.4"
          />
        </svg>
      );

    case "yaml":
      return (
        <svg {...commonProps}>
          <path
            d="M2.5 4.2H9.5M5 8H13.5M5 11.8H11.5"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          <circle cx="2.6" cy="8" r="1" fill="currentColor" />
          <circle cx="2.6" cy="11.8" r="1" fill="currentColor" />
        </svg>
      );

    case "c":
      return (
        <svg {...commonProps}>
          <path
            d="M11.8 5.3C11 4.2 9.7 3.6 8.15 3.6C5.45 3.6 3.6 5.45 3.6 8C3.6 10.55 5.45 12.4 8.15 12.4C9.7 12.4 11 11.8 11.8 10.7"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
          />
        </svg>
      );

    default:
      return (
        <svg {...commonProps}>
          <path
            d="M4.2 2.2H9.3L12.6 5.5V12.4C12.6 13.17 11.97 13.8 11.2 13.8H4.2C3.43 13.8 2.8 13.17 2.8 12.4V3.6C2.8 2.83 3.43 2.2 4.2 2.2Z"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
          <path
            d="M9.1 2.4V5.3C9.1 5.63 9.37 5.9 9.7 5.9H12.4"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M5.4 8.5H10M5.4 11H8.4"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </svg>
      );
  }
}
