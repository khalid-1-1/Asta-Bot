(function () {
  function labelTables() {
    var tables = document.querySelectorAll("table");
    for (var i = 0; i < tables.length; i++) {
      var t = tables[i];
      if (t.closest(".markdown-body")) continue;
      var heads = Array.prototype.map.call(t.querySelectorAll("thead th"), function (th) { return th.textContent.trim(); });
      var cells = t.querySelectorAll("tbody td");
      for (var j = 0; j < cells.length; j++) {
        var td = cells[j];
        if (td.hasAttribute("data-label")) continue;
        var idx = Array.prototype.indexOf.call(td.parentNode.children, td);
        td.setAttribute("data-label", heads[idx] || "");
      }
    }
  }
  var pending = false;
  function schedule() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(function () { pending = false; labelTables(); });
  }
  function start() {
    labelTables();
    new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
