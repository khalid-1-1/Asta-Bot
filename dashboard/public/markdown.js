
(function (root) {
  "use strict";

  var ENTITY_OK = /&(?!(?:#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]{1,31});)/gi;

  function escText(s) { return String(s).replace(ENTITY_OK, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }

  function escStrict(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }

  var NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", colon: ":", tab: "\t", newline: "\n", sol: "/", lpar: "(", rpar: ")" };
  function decodeEntities(s) {
    return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);?/gi, function (m, e) {
      if (e.charAt(0) === "#") {
        var n = e.charAt(1).toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : "";
      }
      var k = e.toLowerCase();
      return Object.prototype.hasOwnProperty.call(NAMED, k) ? NAMED[k] : m;
    });
  }

  function safeUrl(u) {
    var decoded = decodeEntities(u).trim();
    var cleaned = decoded.replace(/[\u0000-\u0020\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/g, "");
    if (!cleaned) return null;
    var m = /^([a-z][a-z0-9+.\-]*):/i.exec(cleaned);
    if (m && !/^(https?|mailto|tel)$/i.test(m[1])) return null;
    return escStrict(cleaned);
  }

  var VOID = { br: 1, hr: 1, img: 1 };
  var TAGS = {
    p: ["align"], div: ["align"], center: [], span: [],
    h1: ["align"], h2: ["align"], h3: ["align"], h4: ["align"], h5: ["align"], h6: ["align"],
    b: [], strong: [], i: [], em: [], u: [], s: [], del: [], ins: [], code: [], kbd: [], sub: [], sup: [], small: [],
    br: [], hr: [], details: ["open"], summary: [],
    a: ["href", "title"], img: ["src", "alt", "width", "height", "title"]
  };
  var BLOCK_TAGS = /^(p|div|center|h[1-6]|details|summary|hr)$/;
  var TAG_RE = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:\s+[a-zA-Z_:][-a-zA-Z0-9_:.]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/g;
  var ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

  function sanitizeTag(close, name, attrStr, selfClose) {
    name = name.toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(TAGS, name)) return null;
    if (close) return VOID[name] ? "" : "</" + (name === "center" ? "div" : name) + ">";
    var allowed = TAGS[name], attrs = {}, m;
    ATTR_RE.lastIndex = 0;
    while ((m = ATTR_RE.exec(attrStr || ""))) {
      var an = m[1].toLowerCase();
      if (allowed.indexOf(an) === -1) continue;
      attrs[an] = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : "";
    }
    var out = "<", cls = [];
    out += name === "center" ? "div" : name;
    if (name === "center") cls.push("md-center");
    if (attrs.align && /^(left|center|right|justify)$/i.test(attrs.align.trim())) cls.push("md-align-" + attrs.align.trim().toLowerCase());
    if (cls.length) out += ' class="' + cls.join(" ") + '"';
    if (name === "a") {
      var href = attrs.href !== undefined ? safeUrl(attrs.href) : null;
      if (href) {
        out += ' href="' + href + '"';
        if (/^https?:/i.test(decodeEntities(attrs.href).trim())) out += ' target="_blank" rel="noopener noreferrer"';
      }
      if (attrs.title) out += ' title="' + escStrict(decodeEntities(attrs.title)) + '"';
    } else if (name === "img") {
      var src = attrs.src !== undefined ? safeUrl(attrs.src) : null;
      if (!src) return escText(attrs.alt ? decodeEntities(attrs.alt) : "");
      out += ' src="' + src + '" alt="' + escStrict(decodeEntities(attrs.alt || "")) + '" loading="lazy"';
      ["width", "height"].forEach(function (k) {
        if (attrs[k] && /^\d{1,4}(%|px)?$/.test(attrs[k].trim())) out += " " + k + '="' + attrs[k].trim() + '"';
      });
      if (attrs.title) out += ' title="' + escStrict(decodeEntities(attrs.title)) + '"';
    } else if (name === "details" && attrs.open !== undefined) {
      out += " open";
    }
    return out + (VOID[name] ? ">" : ">");
  }

  function sanitizeHtmlChunk(html) {
    html = html.replace(/<!--[\s\S]*?-->/g, "");
    var out = "", last = 0, m;
    TAG_RE.lastIndex = 0;
    while ((m = TAG_RE.exec(html))) {
      out += escText(html.slice(last, m.index));
      var safe = sanitizeTag(m[1], m[2], m[3], m[4]);
      out += safe === null ? escText(m[0]) : safe;
      last = m.index + m[0].length;
    }
    return out + escText(html.slice(last));
  }

  function inline(text) {
    var stash = [];
    function keep(html) { stash.push(html); return "\u0000" + (stash.length - 1) + "\u0000"; }

    text = text.replace(/<!--[\s\S]*?-->/g, "");

    text = text.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, function (_, __, code) {
      return keep("<code>" + escStrict(code.trim()) + "</code>");
    });

    TAG_RE.lastIndex = 0;
    text = text.replace(TAG_RE, function (m, close, name, attrs, selfClose) {
      var safe = sanitizeTag(close, name, attrs, selfClose);
      return safe === null ? m : keep(safe);
    });

    text = escText(text);

    text = text.replace(/!\[([^\]]*)\]\(\s*([^)\s]+)(?:\s+&quot;([^&]*)&quot;)?\s*\)/g, function (_, alt, url, title) {
      var s = safeUrl(url);
      if (!s) return alt;
      return keep('<img src="' + s + '" alt="' + alt + '"' + (title ? ' title="' + title + '"' : "") + ' loading="lazy">');
    });

    text = text.replace(/\[([^\]]+)\]\(\s*([^)\s]+)(?:\s+&quot;([^&]*)&quot;)?\s*\)/g, function (_, label, url, title) {
      var s = safeUrl(url);
      if (!s) return label;
      var ext = /^https?:/i.test(decodeEntities(url).trim());
      return keep('<a href="' + s + '"' + (title ? ' title="' + title + '"' : "") + (ext ? ' target="_blank" rel="noopener noreferrer"' : "") + ">" + label + "</a>");
    });

    text = text.replace(/&lt;(https?:\/\/[^\s&]+)&gt;/g, function (_, url) {
      var s = safeUrl(url);
      return s ? keep('<a href="' + s + '" target="_blank" rel="noopener noreferrer">' + url + "</a>") : url;
    });
    text = text.replace(/(^|[\s(>])(https?:\/\/[^\s<)\u0000]+)/g, function (_, pre, url) {
      var s = safeUrl(url);
      return s ? pre + keep('<a href="' + s + '" target="_blank" rel="noopener noreferrer">' + url + "</a>") : pre + url;
    });

    text = text
      .replace(/\*\*\*([^*\n]+)\*\*\*/g, "<strong><em>$1</em></strong>")
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .replace(/__([^_\n]+)__/g, "<strong>$1</strong>")
      .replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>")
      .replace(/(^|[^\w_])_([^_\n]+)_(?!\w)/g, "$1<em>$2</em>")
      .replace(/~~([^~\n]+)~~/g, "<del>$1</del>")
      .replace(/ {2,}\n/g, "<br>\n");

    var guard = 0;
    while (/\u0000\d+\u0000/.test(text) && guard++ < 5) {
      text = text.replace(/\u0000(\d+)\u0000/g, function (_, i) { return stash[+i]; });
    }
    return text;
  }

  var RE = {
    fence: /^\s{0,3}(```+|~~~+)\s*([\w+-]*)\s*$/,
    heading: /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/,
    hr: /^\s{0,3}([-*_])(\s*\1){2,}\s*$/,
    quote: /^\s{0,3}>\s?/,
    list: /^(\s*)([-*+]|\d+[.)])\s+(.*)$/,
    tableSep: /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/,
    htmlBlock: /^\s{0,3}<\/?(p|div|center|h[1-6]|details|summary|hr)(\s|\/?>|$)/i
  };

  function splitRow(line) {
    line = line.trim();
    if (line.charAt(0) === "|") line = line.slice(1);
    if (line.charAt(line.length - 1) === "|" && line.charAt(line.length - 2) !== "\\") line = line.slice(0, -1);
    return line.split(/(?<!\\)\|/).map(function (c) { return c.trim().replace(/\\\|/g, "|"); });
  }

  function renderList(lines) {
    var html = "", stack = [];
    function openList(tag, indent) { stack.push({ indent: indent, tag: tag }); html += "<" + tag + ">"; }
    function closeList() { var l = stack.pop(); html += "</li></" + l.tag + ">"; }
    lines.forEach(function (line) {
      var m = RE.list.exec(line);
      if (!m) { html += " " + inline(line.trim()); return; }
      var indent = m[1].replace(/\t/g, "    ").length;
      var tag = /\d/.test(m[2]) ? "ol" : "ul";
      var body = m[3], task = /^\[( |x|X)\]\s+(.*)$/.exec(body), cls = "";
      if (task) { cls = ' class="task"'; body = '<input type="checkbox" disabled' + (task[1] !== " " ? " checked" : "") + "> " + inline(task[2]); }
      else body = inline(body);
      if (!stack.length) openList(tag, indent);
      else if (indent > stack[stack.length - 1].indent) openList(tag, indent);
      else {
        while (stack.length > 1 && indent < stack[stack.length - 1].indent) closeList();
        html += "</li>";
      }
      html += "<li" + cls + ">" + body;
    });
    while (stack.length) closeList();
    return html;
  }

  function render(src) {
    var lines = String(src == null ? "" : src).replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "").replace(/<!--[\s\S]*?-->/g, "").split("\n");
    var html = blocks(lines);

    var opens = (html.match(/<details[\s>]/g) || []).length, closes = (html.match(/<\/details>/g) || []).length;
    for (; closes < opens; closes++) html += "</details>";
    return html;
  }

  function blocks(lines) {
    var out = [], i = 0;
    while (i < lines.length) {
      var line = lines[i], m;
      if (!line.trim()) { i++; continue; }

      if ((m = RE.fence.exec(line))) {
        var fence = m[1], lang = m[2], buf = [];
        i++;
        while (i < lines.length && !(lines[i].trim().indexOf(fence.charAt(0).repeat(fence.length)) === 0 && /^\s*(`+|~+)\s*$/.test(lines[i]))) { buf.push(lines[i]); i++; }
        i++;
        out.push('<pre dir="ltr"><code' + (lang ? ' class="lang-' + escStrict(lang) + '"' : "") + ">" + escStrict(buf.join("\n")) + "</code></pre>");
        continue;
      }

      if (RE.htmlBlock.test(line)) {
        var h = [];
        while (i < lines.length && lines[i].trim()) { h.push(lines[i]); i++; }
        var safeChunk = sanitizeHtmlChunk(h.join("\n"));

        out.push(/^\s*<\/?(details|summary)\b/i.test(h[0]) ? safeChunk : '<div class="md-html" dir="auto">' + safeChunk + "</div>");
        continue;
      }

      if ((m = RE.heading.exec(line))) {
        var lvl = m[1].length;
        out.push("<h" + lvl + ' dir="auto">' + inline(m[2]) + "</h" + lvl + ">");
        i++; continue;
      }
      if (RE.hr.test(line)) { out.push("<hr>"); i++; continue; }

      if (RE.quote.test(line)) {
        var q = [];
        while (i < lines.length && RE.quote.test(lines[i])) { q.push(lines[i].replace(RE.quote, "")); i++; }
        var kind = null, cm = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i.exec(q[0] || "");
        if (cm) { kind = cm[1].toLowerCase(); q.shift(); }
        out.push('<blockquote dir="auto"' + (kind ? ' class="callout callout-' + kind + '"' : "") + ">" +
          (kind ? '<p class="callout-title">' + kind.toUpperCase() + "</p>" : "") + blocks(q) + "</blockquote>");
        continue;
      }

      if (line.indexOf("|") !== -1 && i + 1 < lines.length && RE.tableSep.test(lines[i + 1]) && lines[i + 1].indexOf("-") !== -1) {
        var head = splitRow(line), aligns = splitRow(lines[i + 1]).map(function (c) {
          var l = c.charAt(0) === ":", r = c.charAt(c.length - 1) === ":";
          return l && r ? "center" : r ? "right" : l ? "left" : "";
        });
        i += 2;
        var rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].indexOf("|") !== -1) { rows.push(splitRow(lines[i])); i++; }
        var cell = function (tag, c, idx) { return "<" + tag + (aligns[idx] ? ' class="md-align-' + aligns[idx] + '"' : "") + ' dir="auto">' + inline(c) + "</" + tag + ">"; };
        out.push('<div class="table-wrap"><table><thead><tr>' + head.map(function (c, k) { return cell("th", c, k); }).join("") + "</tr></thead><tbody>" +
          rows.map(function (r) { return "<tr>" + head.map(function (_, k) { return cell("td", r[k] || "", k); }).join("") + "</tr>"; }).join("") + "</tbody></table></div>");
        continue;
      }

      if (RE.list.test(line)) {
        var l = [];
        while (i < lines.length && lines[i].trim() && !RE.heading.test(lines[i]) && !RE.fence.test(lines[i]) && (RE.list.test(lines[i]) || /^\s+\S/.test(lines[i]))) { l.push(lines[i]); i++; }
        out.push('<div class="md-list" dir="auto">' + renderList(l) + "</div>");
        continue;
      }

      var p = [];
      while (i < lines.length && lines[i].trim() && !RE.heading.test(lines[i]) && !RE.fence.test(lines[i]) && !RE.quote.test(lines[i]) && !RE.hr.test(lines[i]) && !RE.list.test(lines[i]) && !RE.htmlBlock.test(lines[i])) { p.push(lines[i]); i++; }
      out.push('<p dir="auto">' + inline(p.join("\n")) + "</p>");
    }
    return out.join("\n");
  }

  root.AstaMarkdown = { render: render };
})(typeof window !== "undefined" ? window : globalThis);
