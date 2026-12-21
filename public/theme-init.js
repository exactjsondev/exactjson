(() => {
  try {
    if (localStorage.getItem("exactjson_theme") === "carbon") {
      document.documentElement.dataset.theme = "carbon";
      const meta = document.querySelector('meta[name="color-scheme"]');
      if (meta) {
        meta.setAttribute("content", "dark");
      }
    }
  } catch {
    // Storage unavailable in strict browser modes
  }
})();
