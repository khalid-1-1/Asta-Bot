(function () {
  var canvas = document.createElement("canvas");
  canvas.id = "astaBg";
  canvas.setAttribute("aria-hidden", "true");
  var ctx = canvas.getContext("2d");
  if (!ctx) return;
  var glyphs = ["{", "}", "</>", "=>", "();", "0", "1", "$", ">_", "#", "[]", "&&", "fn", "git", "npm", "AI"];
  var colors = ["56,189,248", "34,211,238", "37,99,235"];
  var cols = [];
  var nodes = [];
  var size = 18;
  var w = 0;
  var h = 0;
  var reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  var last = 0;
  var raf = 0;

  function resize() {
    var dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    w = window.innerWidth;
    h = window.innerHeight;
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    var gap = w < 600 ? 44 : 34;
    cols = [];
    for (var x = gap / 2; x < w; x += gap) cols.push({ x: x, y: Math.random() * h, v: 12 + Math.random() * 22, g: glyphs[(Math.random() * glyphs.length) | 0], c: colors[(Math.random() * colors.length) | 0] });
    var count = w < 600 ? 14 : 26;
    nodes = [];
    for (var i = 0; i < count; i++) nodes.push({ x: Math.random() * w, y: Math.random() * h, vx: (Math.random() - .5) * 8, vy: (Math.random() - .5) * 8 });
  }

  function draw(dt) {
    ctx.clearRect(0, 0, w, h);
    ctx.font = size + "px ui-monospace, Menlo, Consolas, monospace";
    for (var i = 0; i < cols.length; i++) {
      var c = cols[i];
      c.y += c.v * dt;
      if (c.y > h + 120) { c.y = -20; c.g = glyphs[(Math.random() * glyphs.length) | 0]; }
      for (var k = 0; k < 6; k++) {
        ctx.fillStyle = "rgba(" + c.c + "," + (0.5 - k * 0.08) + ")";
        ctx.fillText(k === 0 ? c.g : glyphs[(i * 7 + k * 3) % glyphs.length], c.x, c.y - k * size);
      }
    }
    ctx.lineWidth = 1;
    for (var a = 0; a < nodes.length; a++) {
      var n = nodes[a];
      n.x += n.vx * dt; n.y += n.vy * dt;
      if (n.x < 0 || n.x > w) n.vx *= -1;
      if (n.y < 0 || n.y > h) n.vy *= -1;
      for (var b = a + 1; b < nodes.length; b++) {
        var m = nodes[b];
        var d = Math.hypot(n.x - m.x, n.y - m.y);
        if (d < 150) { ctx.strokeStyle = "rgba(56,189,248," + (0.22 * (1 - d / 150)) + ")"; ctx.beginPath(); ctx.moveTo(n.x, n.y); ctx.lineTo(m.x, m.y); ctx.stroke(); }
      }
      ctx.fillStyle = "rgba(34,211,238,.55)";
      ctx.fillRect(n.x - 1.5, n.y - 1.5, 3, 3);
    }
  }

  function frame(t) {
    raf = requestAnimationFrame(frame);
    if (t - last < 66) return;
    var dt = Math.min((t - last) / 1000, 0.2);
    last = t;
    draw(dt);
  }

  function start() {
    document.body.insertBefore(canvas, document.body.firstChild);
    resize();
    window.addEventListener("resize", function () { resize(); if (reduced) draw(0); });
    if (reduced) { draw(0); return; }
    raf = requestAnimationFrame(frame);
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) cancelAnimationFrame(raf); else raf = requestAnimationFrame(frame);
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();
