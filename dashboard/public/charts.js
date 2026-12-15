

const AstaCharts = (() => {
    const VB_W = 640;

    function esc(str) {
        return String(str ?? "").replace(/[&<>"']/g, (c) => ({
            "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
        }[c]));
    }

    function niceMax(max) {
        if (max <= 0) return 4;
        const magnitude = Math.pow(10, Math.floor(Math.log10(max)));
        const norm = max / magnitude;
        let step;
        if (norm <= 1) step = 1;
        else if (norm <= 2) step = 2;
        else if (norm <= 5) step = 5;
        else step = 10;
        return step * magnitude;
    }

    function emptyState(message) {
        return `<div class="state-box" style="padding:32px 16px;">
            <svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 3v18h18M7 15l3.5-4.5 3 3L19 8" stroke-linecap="round" stroke-linejoin="round"/></svg>
            <div class="state-msg">${esc(message || "No data available yet.")}</div>
        </div>`;
    }

    function hasAnyData(series) {
        return series.some((s) => Array.isArray(s.data) && s.data.some((v) => typeof v === "number" && !Number.isNaN(v)));
    }

    function line(opts) {
        const { labels = [], series = [], height = 220, formatY } = opts;
        if (!series.length || !labels.length || !hasAnyData(series)) return emptyState(opts.emptyMessage);

        // Fix D - the SVG used to keep a fixed 640-wide viewBox, so on a phone
        // the whole chart (axis labels included) was scaled to ~50% and the
        // 9.5px tick text became unreadable. The viewBox now follows the space
        // the chart actually gets, so one SVG unit is about one CSS pixel.
        const w = Math.max(260, Number(opts.width) || VB_W);
        const tight = w < 420;
        const axisFont = tight ? 11 : 10.5;
        const padL = tight ? 30 : 36, padR = 10, padT = 14, padB = 26;
        const h = height;
        const plotW = w - padL - padR;
        const plotH = h - padT - padB;

        const allVals = series.flatMap((s) => s.data || []).filter((v) => typeof v === "number");
        const rawMax = Math.max(0, ...allVals);
        const maxV = niceMax(rawMax || 1);
        const n = labels.length;
        const stepX = n > 1 ? plotW / (n - 1) : 0;

        const xAt = (i) => padL + stepX * i;
        const yAt = (v) => padT + plotH - (v / maxV) * plotH;

        const gridLines = [0, 0.25, 0.5, 0.75, 1].map((f) => {
            const y = padT + plotH * (1 - f);
            const val = Math.round(maxV * f);
            return `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="var(--border-soft)" stroke-width="1"/>
                    <text x="${padL - 8}" y="${y + 3}" text-anchor="end" font-size="${axisFont}" fill="var(--muted-2)">${formatY ? esc(formatY(val)) : val}</text>`;
        }).join("");

        const labelEvery = Math.max(1, Math.ceil(n / (tight ? 4 : 7)));
        const xLabels = labels.map((lab, i) => {
            if (i % labelEvery !== 0 && i !== n - 1) return "";
            return `<text x="${xAt(i)}" y="${h - 6}" text-anchor="middle" font-size="${axisFont}" fill="var(--muted-2)">${esc(lab)}</text>`;
        }).join("");

        const seriesSvg = series.map((s) => {
            const data = s.data || [];
            const pts = data.map((v, i) => `${xAt(i)},${yAt(v || 0)}`).join(" ");
            const areaPath = s.area === false ? "" : `<polygon points="${pts} ${xAt(data.length - 1)},${yAt(0)} ${xAt(0)},${yAt(0)}" fill="${s.color}" opacity="0.12"/>`;
            const dots = data.map((v, i) => `<circle cx="${xAt(i)}" cy="${yAt(v || 0)}" r="2.6" fill="${s.color}" class="chart-dot"><title>${esc(s.name)}: ${esc(labels[i])} = ${v}</title></circle>`).join("");
            return `${areaPath}
                    <polyline points="${pts}" fill="none" stroke="${s.color}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>
                    ${dots}`;
        }).join("");

        return `<div class="chart-svg-wrap"><svg viewBox="0 0 ${w} ${h}" xmlns="http://www.w3.org/2000/svg">
            ${gridLines}
            ${seriesSvg}
            ${xLabels}
        </svg></div>`;
    }

    function bar(opts) {
        const { labels = [], series = [], height = 220, formatY, horizontal = false } = opts;
        if (!series.length || !labels.length || !hasAnyData(series)) return emptyState(opts.emptyMessage);

        // Fix D - a fixed 92px label gutter clipped long plugin names, and the
        // value label printed after a full-width bar ran off the right edge.
        const w = Math.max(260, Number(opts.width) || VB_W);
        const tight = w < 420;
        const longest = labels.reduce((m, l) => Math.max(m, String(l).length), 0);
        const charW = tight ? 6.4 : 6.8;
        const gutter = Math.max(56, Math.min(tight ? 108 : 150, Math.round(longest * charW) + 12));
        const padL = horizontal ? gutter : (tight ? 30 : 36), padR = tight ? 34 : 40, padT = 10, padB = horizontal ? 10 : 30;
        const h = Math.max(height, horizontal ? labels.length * (tight ? 26 : 30) + 20 : height);
        const plotW = w - padL - padR;
        const plotH = h - padT - padB;
        const n = labels.length;
        const allVals = series.flatMap((s) => s.data || []);
        const maxV = niceMax(Math.max(0, ...allVals) || 1);

        if (horizontal) {
            const barH = Math.min(22, (plotH / n) - 10);
            const rows = labels.map((lab, i) => {
                const cy = padT + (plotH / n) * (i + 0.5);
                const val = series[0].data[i] || 0;
                const bw = (val / maxV) * plotW;
                const short = String(lab).length > (tight ? 13 : 20) ? String(lab).slice(0, tight ? 12 : 19) + "…" : String(lab);
                return `<text x="${padL - 10}" y="${cy + 4}" text-anchor="end" font-size="${tight ? 11 : 10.5}" fill="var(--text-dim)">${esc(short)}<title>${esc(lab)}</title></text>
                        <rect x="${padL}" y="${cy - barH / 2}" width="${plotW}" height="${barH}" rx="5" fill="var(--panel-3)"/>
                        <rect x="${padL}" y="${cy - barH / 2}" width="${Math.max(2, bw)}" height="${barH}" rx="5" fill="${series[0].color}"><title>${esc(lab)}: ${val}</title></rect>
                        <text x="${Math.min(w - padR + 10, padL + Math.max(2, bw) + 8)}" y="${cy + 4}" font-size="${tight ? 11 : 10.5}" fill="var(--text)" font-weight="700">${val}</text>`;
            }).join("");
            return `<div class="chart-svg-wrap"><svg viewBox="0 0 ${w} ${h}" xmlns="http://www.w3.org/2000/svg">${rows}</svg></div>`;
        }

        const groupW = plotW / n;
        const barGap = 6;
        const barW = Math.min(30, (groupW - barGap) / series.length);

        const gridLines = [0, 0.5, 1].map((f) => {
            const y = padT + plotH * (1 - f);
            const val = Math.round(maxV * f);
            return `<line x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}" stroke="var(--border-soft)" stroke-width="1"/>
                    <text x="${padL - 8}" y="${y + 3}" text-anchor="end" font-size="${tight ? 11 : 10.5}" fill="var(--muted-2)">${formatY ? esc(formatY(val)) : val}</text>`;
        }).join("");

        const bars = labels.map((lab, i) => {
            const groupX = padL + groupW * i + (groupW - barW * series.length) / 2;
            const seriesBars = series.map((s, si) => {
                const val = (s.data && s.data[i]) || 0;
                const bh = (val / maxV) * plotH;
                const x = groupX + si * barW;
                return `<rect x="${x}" y="${padT + plotH - bh}" width="${Math.max(1, barW - 2)}" height="${Math.max(0, bh)}" rx="3" fill="${s.color}"><title>${esc(s.name)} - ${esc(lab)}: ${val}</title></rect>`;
            }).join("");
            const labelEvery = Math.max(1, Math.ceil(n / (tight ? 5 : 8)));
            const showLabel = i % labelEvery === 0 || i === n - 1;
            return `${seriesBars}${showLabel ? `<text x="${padL + groupW * (i + 0.5)}" y="${h - 8}" text-anchor="middle" font-size="${tight ? 11 : 10.5}" fill="var(--muted-2)">${esc(lab)}</text>` : ""}`;
        }).join("");

        return `<div class="chart-svg-wrap"><svg viewBox="0 0 ${w} ${h}" xmlns="http://www.w3.org/2000/svg">${gridLines}${bars}</svg></div>`;
    }

    function donut(opts) {
        const { segments = [], height = 220, centerLabel, centerValue } = opts;
        const total = segments.reduce((s, seg) => s + (seg.value || 0), 0);
        if (!segments.length || total <= 0) return emptyState(opts.emptyMessage);

        const w = height;
        const cx = w / 2, cy = height / 2;
        const r = Math.min(w, height) / 2 - 14;
        const rInner = r * 0.62;
        let angle = -Math.PI / 2;

        const arcs = segments.map((seg) => {
            const frac = (seg.value || 0) / total;
            const start = angle;
            const end = angle + frac * Math.PI * 2;
            angle = end;
            const large = end - start > Math.PI ? 1 : 0;
            const x1 = cx + r * Math.cos(start), y1 = cy + r * Math.sin(start);
            const x2 = cx + r * Math.cos(end), y2 = cy + r * Math.sin(end);
            const ix1 = cx + rInner * Math.cos(end), iy1 = cy + rInner * Math.sin(end);
            const ix2 = cx + rInner * Math.cos(start), iy2 = cy + rInner * Math.sin(start);
            const path = `M ${x1} ${y1} A ${r} ${r} 0 ${large} 1 ${x2} ${y2} L ${ix1} ${iy1} A ${rInner} ${rInner} 0 ${large} 0 ${ix2} ${iy2} Z`;
            return `<path d="${path}" fill="${seg.color}"><title>${esc(seg.label)}: ${seg.value}</title></path>`;
        }).join("");

        const center = centerValue != null
            ? `<text x="${cx}" y="${cy - 2}" text-anchor="middle" font-size="20" font-weight="700" fill="var(--text)">${esc(centerValue)}</text>
               <text x="${cx}" y="${cy + 16}" text-anchor="middle" font-size="10" fill="var(--muted)">${esc(centerLabel || "")}</text>`
            : "";

        return `<div class="chart-svg-wrap" style="max-width:${height}px;margin:0 auto;"><svg viewBox="0 0 ${w} ${height}" xmlns="http://www.w3.org/2000/svg">${arcs}${center}</svg></div>`;
    }

    function sparkline(data, opts = {}) {
        const { color = "var(--accent)", height = 44, width = 220 } = opts;
        if (!Array.isArray(data) || data.length < 2) return `<div class="muted" style="font-size:11px;">Collecting samples…</div>`;
        const max = Math.max(...data, 1);
        const min = Math.min(...data, 0);
        const range = max - min || 1;
        const stepX = width / (data.length - 1);
        const pts = data.map((v, i) => `${i * stepX},${height - ((v - min) / range) * (height - 4) - 2}`).join(" ");
        return `<svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">
            <polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
        </svg>`;
    }

    return { line, bar, donut, sparkline, emptyState };
})();
