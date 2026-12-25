import * as fs from "node:fs";
import * as path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const tauriVersion = (() => {
  try {
    const raw = fs.readFileSync(
      path.resolve(import.meta.dirname, "src-tauri/tauri.conf.json"),
      "utf8",
    );
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "0.0.1";
  } catch {
    return "0.0.1";
  }
})();

export default defineConfig({
  // Relative base keeps assets working both under Tauri's root origin and Core's `/app/*` static mount.
  base: "./",
  plugins: [react(), tailwindcss()],
  define: {
    __MIRA_UI_VERSION__: JSON.stringify(tauriVersion),
  },
  clearScreen: false,
  build: {
    target: "esnext",
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (id.includes("react-dom") || id.includes("/react/") || id.includes("scheduler")) {
            return "vendor-react";
          }
          if (
            (id.includes("@codemirror/") &&
              !id.includes("@codemirror/lang-") &&
              !id.includes("@codemirror/legacy-modes")) ||
            id.includes("@lezer/common") ||
            id.includes("@lezer/highlight") ||
            id.includes("@lezer/lr")
          ) {
            return "vendor-codemirror";
          }
          if (id.includes("@radix-ui")) {
            return "vendor-radix";
          }
          if (
            id.includes("react-markdown") ||
            id.includes("remark-") ||
            id.includes("rehype-") ||
            id.includes("mdast-") ||
            id.includes("micromark") ||
            id.includes("unist-")
          ) {
            return "vendor-markdown";
          }
          if (id.includes("lucide-react")) {
            return "vendor-icons";
          }
          if (id.includes("i18next")) {
            return "vendor-i18n";
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
});
