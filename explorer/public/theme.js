// Theme: light or dark. Loaded in <head> so the page never flashes the wrong theme.
// A choice made with the header toggle is remembered; until then the device's setting is used.
(function () {
  "use strict";
  var KEY = "luxe-theme";
  var root = document.documentElement;
  var media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: light)") : null;
  var saved = null;
  try { saved = localStorage.getItem(KEY); } catch (_) {}

  function apply(theme) {
    root.setAttribute("data-theme", theme);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "light" ? "#faf6ee" : "#0c0a07");
    var btn = document.getElementById("themeBtn");
    if (btn) {
      var next = theme === "light" ? "dark" : "light";
      btn.setAttribute("aria-label", "Switch to " + next + " theme");
      btn.setAttribute("title", "Switch to " + next + " theme");
    }
  }

  apply(saved === "light" || saved === "dark" ? saved : media && media.matches ? "light" : "dark");

  // Follow the device while no choice has been made.
  if (media && media.addEventListener) {
    media.addEventListener("change", function (e) { if (!saved) apply(e.matches ? "light" : "dark"); });
  }

  document.addEventListener("DOMContentLoaded", function () {
    apply(root.getAttribute("data-theme"));
    var btn = document.getElementById("themeBtn");
    if (!btn) return;
    btn.addEventListener("click", function () {
      var theme = root.getAttribute("data-theme") === "light" ? "dark" : "light";
      root.classList.add("theme-anim");
      apply(theme);
      saved = theme;
      try { localStorage.setItem(KEY, theme); } catch (_) {}
      setTimeout(function () { root.classList.remove("theme-anim"); }, 400);
    });
  });
})();
