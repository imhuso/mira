/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "l2-api-zero-dependencies",
      comment:
        "L2 contract packages (packages/*-api, including model-api) must have zero dependencies on any other package or external module.",
      severity: "error",
      from: {
        path: "^packages/([^/]+-api)/",
      },
      to: {
        pathNot: "^packages/$1/",
      },
    },
    {
      name: "pi-sdk-only-in-runtime-pi",
      comment:
        "PI SDK packages (@earendil-works/*, @mariozechner/*, @oh-my-pi/*) must never be imported outside adapters/runtime-pi.",
      severity: "error",
      from: {
        pathNot: "^adapters/runtime-pi/",
      },
      to: {
        path: "node_modules/(@earendil-works|@mariozechner|@oh-my-pi)/",
      },
    },
    {
      name: "grammy-only-in-plugin-telegram",
      comment:
        "grammy Telegram Bot SDK must only be imported inside plugins/telegram.",
      severity: "error",
      from: {
        pathNot: "^plugins/telegram/",
      },
      to: {
        path: "node_modules/grammy/",
      },
    },
    {
      name: "electron-only-in-desktop-electron",
      comment:
        "Electron APIs must only be imported inside apps/desktop/electron.",
      severity: "error",
      from: {
        pathNot: "^apps/desktop/electron/",
      },
      to: {
        path: "(^electron$|node_modules/electron/)",
      },
    },
    {
      name: "no-import-electron-shell-from-outside",
      comment:
        "Modules outside apps/desktop/electron must not import Electron main/preload files directly.",
      severity: "error",
      from: {
        pathNot: "^apps/desktop/electron/",
      },
      to: {
        path: "^apps/desktop/electron/",
      },
    },
    {
      name: "electron-no-renderer-imports",
      comment:
        "Electron main/preload shell must not import renderer code under apps/desktop/src.",
      severity: "error",
      from: {
        path: "^apps/desktop/electron/",
      },
      to: {
        path: "^apps/desktop/src/",
      },
    },
    {
      name: "runtime-pi-internals-private",
      comment:
        "Only adapters/runtime-pi may import internal modules of adapters/runtime-pi.",
      severity: "error",
      from: {
        pathNot: "^adapters/runtime-pi/",
      },
      to: {
        path: "^adapters/runtime-pi/src/(?!index\\.ts$)",
      },
    },
    {
      name: "no-import-adapters-from-upper-layers",
      comment:
        "L1 adapters must not be imported directly by kernel, app, ui-kit, or plugins.",
      severity: "error",
      from: {
        path: "^(packages/kernel|packages/app|packages/ui-kit|plugins)/",
      },
      to: {
        path: "^adapters/",
      },
    },
    {
      name: "adapters-no-upper-layer-deps",
      comment:
        "L1 adapters may only depend on L2 contract packages (*-api) and external SDKs, never on L3-L5, plugins, or apps.",
      severity: "error",
      from: {
        path: "^adapters/",
      },
      to: {
        path: "^(packages/(?![^/]+-api/)|plugins/|apps/)",
      },
    },
    {
      name: "adapters-no-cross-adapter-imports",
      comment: "Adapters must not import other adapters directly.",
      severity: "error",
      from: {
        path: "^adapters/([^/]+)/",
      },
      to: {
        path: "^adapters/",
        pathNot: "^adapters/$1/",
      },
    },
    {
      name: "kernel-no-upper-layer-deps",
      comment:
        "L3 kernel must not depend on app, ui-kit, plugins, apps, or adapters.",
      severity: "error",
      from: {
        path: "^packages/kernel/",
      },
      to: {
        path: "^(packages/app|packages/ui-kit|plugins|apps|adapters)/",
      },
    },
    {
      name: "app-no-upper-layer-deps",
      comment:
        "L4 app must not depend on ui-kit or apps.",
      severity: "error",
      from: {
        path: "^packages/app/",
      },
      to: {
        path: "^(packages/ui-kit|apps)/",
      },
    },
    {
      name: "plugins-no-apps-deps",
      comment:
        "Plugins must not depend on apps/*.",
      severity: "error",
      from: {
        path: "^plugins/",
      },
      to: {
        path: "^apps/",
      },
    },
    {
      name: "no-pi-sdk-leakage",
      comment:
        "PI SDK details must never leak outside adapters/runtime-pi.",
      severity: "error",
      from: {
        pathNot: "^adapters/runtime-pi/",
      },
      to: {
        path: "node_modules/(@earendil-works|@oh-my-pi)/",
      },
    },
    {
      name: "no-cross-plugin-imports",
      comment:
        "Plugins must not import other plugins directly; communicate only via kernel services and events.",
      severity: "error",
      from: {
        path: "^plugins/((?!all/)[^/]+)/",
      },
      to: {
        path: "^plugins/",
        pathNot: "^plugins/$1/",
      },
    },
    {
      name: "only-apps-may-import-plugins-all",
      comment:
        "Only application entrypoints under apps/* (and plugins/all itself) may import plugins/all.",
      severity: "error",
      from: {
        pathNot: "^(apps/|plugins/all/)",
      },
      to: {
        path: "^plugins/all/",
      },
    },
    {
      name: "no-import-plugins-from-outside",
      comment:
        "Modules outside plugins/ (except apps/* importing plugins/all) must not import plugins/.",
      severity: "error",
      from: {
        pathNot: "^(plugins/|apps/)",
      },
      to: {
        path: "^plugins/",
      },
    },
    {
      name: "apps-only-import-plugins-all",
      comment:
        "Application entrypoints under apps/* must import plugins/all rather than individual plugins.",
      severity: "error",
      from: {
        path: "^apps/",
      },
      to: {
        path: "^plugins/(?!all/)",
      },
    },
    {
      name: "no-circular",
      comment: "Circular dependencies are not allowed.",
      severity: "error",
      from: {},
      to: {
        circular: true,
      },
    },
  ],
  options: {
    exclude: {
      path: "(^|/)(dist|target|node_modules|gen|binaries|DerivedData|\\.build|\\.swiftpm)/|^apps/ios/",
    },
    doNotFollow: {
      path: "node_modules",
    },
    tsPreCompilationDeps: true,
    tsConfig: {
      fileName: "tsconfig.json",
    },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default", "types"],
      mainFields: ["types", "typings", "module", "main"],
    },
    reporterOptions: {
      text: {
        highlightFocused: true,
      },
    },
  },
};
