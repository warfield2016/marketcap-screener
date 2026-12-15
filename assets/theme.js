// Loaded in <head> so the saved (or system) theme applies before first paint.
(function () {
  var root = document.documentElement, saved = null;
  var system = window.matchMedia("(prefers-color-scheme: dark)");
  try { saved = localStorage.getItem("theme"); } catch (e) {}
  function apply() {
    root.classList.toggle("dark", saved ? saved === "dark" : system.matches);
    var b = document.getElementById("theme");
    if (b) b.setAttribute("aria-label", root.classList.contains("dark") ? "Switch to light mode" : "Switch to dark mode");
  }
  apply();
  system.addEventListener("change", apply);
  document.addEventListener("DOMContentLoaded", function () {
    apply();
    var b = document.getElementById("theme");
    if (b) b.onclick = function () {
      saved = root.classList.contains("dark") ? "light" : "dark";
      try { localStorage.setItem("theme", saved); } catch (e) {}
      apply();
    };
  });
})();
