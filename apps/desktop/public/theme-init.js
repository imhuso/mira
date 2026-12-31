(function () {
  var STORAGE_KEY = "mira.desktop.settings.v1";
  var COLOR_THEMES = {
    graphite: true,
    mint: true,
    sage: true,
    paper: true,
    amber: true,
    nord: true,
    tokyo: true,
    catppuccin: true,
    sakura: true,
  };
  var theme = "system";
  var colorTheme = "graphite";
  var skin = null;

  try {
    var raw = window.localStorage && window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      var parsed = JSON.parse(raw);
      if (
        parsed &&
        (parsed.theme === "system" ||
          parsed.theme === "dark" ||
          parsed.theme === "light")
      ) {
        theme = parsed.theme;
      }
      if (
        parsed &&
        typeof parsed.colorTheme === "string" &&
        Object.prototype.hasOwnProperty.call(COLOR_THEMES, parsed.colorTheme)
      ) {
        colorTheme = parsed.colorTheme;
      } else if (parsed && typeof parsed.colorTheme === "string") {
        // Written by src/lib/skins.ts when a skin is selected.
        var cached = JSON.parse(window.localStorage.getItem("mira.skin") || "null");
        if (cached && cached.id === parsed.colorTheme) {
          skin = cached;
          colorTheme = cached.extends;
        }
      }
    }
  } catch (_err) {
    // Fall back to system appearance & default palette.
  }

  var effective = theme;
  if (effective !== "light" && effective !== "dark") {
    effective =
      window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: light)").matches
        ? "light"
        : "dark";
  }

  var root = document.documentElement;
  if (root) {
    root.classList.remove("dark", "light");
    root.classList.add(effective);
    root.dataset.theme = colorTheme;
    if (skin) {
      root.dataset.skin = skin.id;
      var colors = (skin.colors && skin.colors[effective]) || {};
      Object.keys(colors).forEach(function (token) {
        root.style.setProperty("--" + token, colors[token]);
      });
    }
  }
})();
