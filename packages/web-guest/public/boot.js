// Runs first, before any other script, stylesheet or render (SPEC 5.13, 04 FM-12): take the key
// fragment into closure scope and scrub it from the address bar and history.
(function () {
  var h = location.hash ? location.hash.slice(1) : "";
  if (h) history.replaceState(null, "", location.pathname + location.search);
  Object.defineProperty(window, "__obmpTake", {
    configurable: true,
    value: function () {
      var x = h;
      h = "";
      delete window.__obmpTake;
      return x;
    },
  });
})();
