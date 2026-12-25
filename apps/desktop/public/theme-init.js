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
  }
})();
