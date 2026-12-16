/* trowel lanes renderer — dependency-free SVG.
 *
 *   GitLanes.mountAll(container, {dataUrl, legend})  // reads <dataUrl>index.json
 *   GitLanes.mount(container, data)                   // one repo card
 */
(function () {
  'use strict';

  const NS = 'http://www.w3.org/2000/svg';
  const W = 960;
  const ME = '#000';
  const OTHERS = ['#9aa3a8', '#c9cfd2', '#6b7c85', '#dfe3e5', '#b3bbbf'];
  const L = {
    streamTop: 14, streamH: 110,
    arcTop: 150, arcH: 26,
    axis: 250, bar: 70,
    ticks: 340,
  };
  const H = L.ticks + 14;
  const fmt = n => n >= 10000 ? (n / 1000).toFixed(0) + 'k'
                 : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
  const pct = x => (100 * x).toFixed((x > 0 && x < 0.01) || (x > 0.995 && x < 1) ? 1 : 0) + '%';
  const day = t => new Date(t * 1000).toLocaleDateString('en-US', {year: 'numeric', month: 'short', day: 'numeric'});

  function el(tag, attrs, parent) {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }

  function colorsFor(data) {
    const map = {};
    let i = 0;
    for (const a of data.authors) map[a] = a === data.me ? ME : OTHERS[i++ % OTHERS.length];
    return a => map[a] || OTHERS[OTHERS.length - 1];
  }

  function summarize(data) {
    const me = data.me;
    const head = data.head_ownership;
    const total = Object.values(head).reduce((a, b) => a + b, 0) || 1;
    let added = 0, addedAll = 0, mineByOthers = 0, othersByMe = 0, ownByMe = 0, commits = 0, commitsAll = 0;
    for (const c of data.commits) {
      if (c.merge) continue;
      commitsAll++;
      addedAll += c.added || 0;
      if (c.author === me) { commits++; added += c.added || 0; }
      for (const [who, [n]] of Object.entries(c.removed || {})) {
        if (c.author === me && who !== me) othersByMe += n;
        else if (c.author === me) ownByMe += n;
        else if (who === me) mineByOthers += n;
      }
    }
    return {share: (head[me] || 0) / total, surviving: head[me] || 0, total,
            added, addedAll, othersByMe, ownByMe, mineByOthers, commits, commitsAll};
  }

  function mount(container, data, opts = {}) {
    const color = colorsFor(data);
    const s = summarize(data);
    const card = document.createElement('section');
    card.className = 'gl-repo';
    card.innerHTML = `
      <div class="gl-head">
        <span class="gl-name">${data.name}</span>
        <span class="gl-share">${pct(s.share)} <span style="font-weight:400;color:var(--muted);font-size:.8rem">of current code written by ${data.me.split(' ')[0]}</span></span>
      </div>
      <div class="gl-stats">
        <span><b>${fmt(s.surviving)}</b> / ${fmt(s.total)} surviving lines</span>
        <span><b>${fmt(s.added)}</b> / ${fmt(s.addedAll)} lines added</span>
        <span><b>${fmt(s.othersByMe)}</b> lines of others' code reworked</span>
        <span><b>${fmt(s.ownByMe)}</b> own lines reworked</span>
        <span><b>${fmt(s.mineByOthers)}</b> of mine reworked by others</span>
        <span><b>${s.commits}</b> / ${s.commitsAll} commits</span>
      </div>`;
    const svg = el('svg', {viewBox: `0 0 ${W} ${H}`, role: 'img',
                           'aria-label': `${data.name}: ${pct(s.share)} of current code by ${data.me}`});
    card.appendChild(svg);
    container.appendChild(card);

    const cs = data.commits.filter(c => !c.merge);
    const t0 = Math.min(...data.commits.map(c => c.t));
    const t1 = Math.max(...data.commits.map(c => c.t));
    const pad = (t1 - t0) * 0.01 || 86400;
    const x = t => ((t - t0 + pad) / (t1 - t0 + 2 * pad)) * W;

    drawStream(svg, data, x, color, t1);
    drawArcs(svg, data, x, color);
    const bars = drawBars(svg, cs, x, color);
    drawTicks(svg, t0, t1, x);

    el('text', {x: 0, y: L.streamTop - 4, class: 'gl-panel-label'}, svg).textContent = 'surviving lines by author';
    el('text', {x: 0, y: L.arcTop - 4, class: 'gl-panel-label'}, svg).textContent = 'commits · merged branches';
    el('text', {x: W, y: L.axis - L.bar - 4 + 18, 'text-anchor': 'end', class: 'gl-panel-label'}, svg).textContent = 'added ↑';
    el('text', {x: W, y: L.axis + L.bar - 6, 'text-anchor': 'end', class: 'gl-panel-label'}, svg).textContent = 'removed ↓ (by original author)';

    attachHover(svg, data, cs, x, bars, opts.tip || document.getElementById('tip'));
    return card;
  }

  // ---- ownership stream: step-after stacked area, me at the bottom ----------
  function drawStream(svg, data, x, color, t1) {
    const series = data.series;
    if (!series.length) return;
    const order = [data.me, ...data.authors.filter(a => a !== data.me)];
    const maxTot = Math.max(...series.map(p => order.reduce((a, k) => a + Math.max(0, p.own[k] || 0), 0)));
    const y = v => L.streamTop + L.streamH - (v / maxTot) * L.streamH;
    const pts = [...series, {t: t1, own: series[series.length - 1].own}];
    const g = el('g', {}, svg);
    const base = pts.map(() => 0);
    for (const a of order) {
      const top = pts.map((p, i) => base[i] + Math.max(0, p.own[a] || 0));
      if (top.every((v, i) => v === base[i])) continue;
      const d = stepPath(pts.map(p => x(p.t)), top.map(y), base.map(y));
      el('path', {d, fill: color(a)}, g);
      top.forEach((v, i) => (base[i] = v));
    }
    el('line', {x1: 0, x2: W, y1: L.streamTop + L.streamH, y2: L.streamTop + L.streamH, stroke: '#000', 'stroke-width': .5}, g);
    el('text', {x: 4, y: L.streamTop + 10}, g).textContent = fmt(maxTot) + ' lines';
  }

  function stepPath(xs, ys, bs) {
    let d = `M${xs[0]},${ys[0]}`;
    for (let i = 1; i < xs.length; i++) d += `H${xs[i]}V${ys[i]}`;
    d += `V${bs[bs.length - 1]}`;
    for (let i = xs.length - 1; i > 0; i--) d += `H${xs[i]}V${bs[i - 1]}`;
    d += `H${xs[0]}Z`;
    return d;
  }

  // ---- merged-branch arcs ---------------------------------------------------
  function drawArcs(svg, data, x, color) {
    const groups = {};
    for (const c of data.commits) if (c.side) (groups[c.side] = groups[c.side] || []).push(c);
    const merges = Object.fromEntries(data.commits.filter(c => c.merge).map(c => [c.sha, c]));
    const g = el('g', {fill: 'none'}, svg);
    const yb = L.arcTop + L.arcH;
    el('line', {x1: 0, x2: W, y1: yb, y2: yb, stroke: '#000', 'stroke-width': 1}, g);
    for (const [m, side] of Object.entries(groups)) {
      const merge = merges[m];
      if (!merge) continue;
      const x1 = x(Math.min(...side.map(c => c.t))), x2 = x(merge.t);
      const counts = {};
      for (const c of side) counts[c.author] = (counts[c.author] || 0) + 1;
      const who = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
      const h = Math.min(L.arcH, 4 + (x2 - x1) * 0.6);
      el('path', {d: `M${x1},${yb} C${x1},${yb - h} ${x2},${yb - h} ${x2},${yb}`,
                  stroke: color(who), 'stroke-width': who === data.me ? 1 : 1.5}, g);
    }
  }

  // ---- per-commit glyphs ----------------------------------------------------
  function drawBars(svg, cs, x, color) {
    const maxN = Math.max(1, ...cs.map(c => Math.max(c.added || 0,
      Object.values(c.removed || {}).reduce((a, [n]) => a + n, 0))));
    const sc = n => n > 0 ? L.bar * Math.log1p(n) / Math.log1p(maxN) : 0;  // log: small rework stays visible
    const g = el('g', {}, svg);
    el('line', {x1: 0, x2: W, y1: L.axis, y2: L.axis, stroke: '#000', 'stroke-width': .5}, g);
    const out = [];
    for (const c of cs) {
      const xc = x(c.t);
      const cg = el('g', {}, g);
      const up = sc(c.added || 0);
      if (up) el('rect', {x: xc - 1, y: L.axis - up, width: 2, height: up, fill: color(c.author)}, cg);
      const rem = Object.entries(c.removed || {}).sort((a, b) => b[1][0] - a[1][0]);
      const totRem = rem.reduce((a, [, [n]]) => a + n, 0);
      const down = sc(totRem);
      let yy = L.axis;
      for (const [who, [n]] of rem) {
        const h = down * n / totRem;
        el('rect', {x: xc - 1, y: yy, width: 2, height: h, fill: color(who)}, cg);
        yy += h;
      }
      if (!up && !down) el('rect', {x: xc - 1, y: L.axis - 1.5, width: 2, height: 3, fill: color(c.author)}, cg);
      out.push({c, x: xc, g: cg});
    }
    return out;
  }

  function drawTicks(svg, t0, t1, x) {
    const g = el('g', {}, svg);
    const d = new Date(t0 * 1000); d.setDate(1); d.setHours(0, 0, 0, 0);
    const months = [];
    while (d.getTime() / 1000 <= t1) { d.setMonth(d.getMonth() + 1); if (d.getTime() / 1000 <= t1) months.push(new Date(d)); }
    const step = Math.max(1, Math.ceil(months.length / 8));
    months.forEach((m, i) => {
      const xm = x(m.getTime() / 1000);
      el('line', {x1: xm, x2: xm, y1: L.ticks - 10, y2: L.ticks - 6, stroke: '#999'}, g);
      if (i % step === 0)
        el('text', {x: xm, y: L.ticks + 6, 'text-anchor': 'middle'}, g).textContent =
          m.toLocaleDateString('en-US', {month: 'short', year: m.getMonth() === 0 || i === 0 ? 'numeric' : undefined});
    });
  }

  // ---- hover ------------------------------------------------------------------
  function attachHover(svg, data, cs, x, bars, tip) {
    const guide = el('line', {y1: L.streamTop, y2: L.axis + L.bar, stroke: '#000', 'stroke-width': .5,
                              'stroke-dasharray': '2 2', visibility: 'hidden'}, svg);
    const hit = el('rect', {x: 0, y: L.streamTop, width: W, height: L.axis + L.bar - L.streamTop, fill: 'transparent'}, svg);
    let active = null;
    const toSvgX = ev => {
      const r = svg.getBoundingClientRect();
      return (ev.clientX - r.left) * W / r.width;
    };
    hit.addEventListener('mousemove', ev => {
      const sx = toSvgX(ev);
      let best = null, bd = Infinity;
      for (const b of bars) { const dd = Math.abs(b.x - sx); if (dd < bd) { bd = dd; best = b; } }
      if (!best || bd > 12) { hide(); return; }
      if (active !== best) {
        if (active) active.g.removeAttribute('opacity');
        bars.forEach(b => b.g.setAttribute('opacity', b === best ? 1 : .35));
        active = best;
      }
      guide.setAttribute('x1', best.x); guide.setAttribute('x2', best.x);
      guide.setAttribute('visibility', 'visible');
      tip.innerHTML = tipHtml(data, best.c);
      tip.hidden = false;
      const pad = 14, tw = tip.offsetWidth, th = tip.offsetHeight;
      let left = ev.clientX + pad, top = ev.clientY + pad;
      if (left + tw > window.innerWidth - 8) left = ev.clientX - tw - pad;
      if (top + th > window.innerHeight - 8) top = ev.clientY - th - pad;
      tip.style.left = left + 'px'; tip.style.top = top + 'px';
    });
    const hide = () => {
      bars.forEach(b => b.g.removeAttribute('opacity'));
      active = null; tip.hidden = true; guide.setAttribute('visibility', 'hidden');
    };
    hit.addEventListener('mouseleave', hide);
  }

  function esc(s) { return s.replace(/[&<>"]/g, ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[ch])); }

  function tipHtml(data, c) {
    const rem = Object.entries(c.removed || {}).sort((a, b) => b[1][0] - a[1][0]);
    const own = ownershipAt(data, c.t);
    let h = `<div class="t-sub">${esc(c.subject)}</div>
             <div class="t-meta">${esc(c.author)} · ${day(c.t)} · ${c.sha.slice(0, 7)}${c.side ? ' · branch' : ''}</div>
             <div>+${fmt(c.added || 0)} lines added</div>`;
    for (const [who, [n, age]] of rem)
      h += `<div>−${fmt(n)} lines by ${esc(who === c.author ? (who === data.me ? 'self' : who + ' (self)') : who)}`
         + `<span style="color:var(--muted)"> · avg ${age < 1 ? '&lt;1' : Math.round(age)} d old</span></div>`;
    if (own != null) h += `<div class="t-meta" style="margin:.25rem 0 0">codebase then: ${pct(own)} ${esc(data.me.split(' ')[0])}</div>`;
    return h;
  }

  function ownershipAt(data, t) {
    let p = null;
    for (const s of data.series) { if (s.t <= t) p = s; else break; }
    if (!p) return null;
    const tot = Object.values(p.own).reduce((a, b) => a + Math.max(0, b), 0);
    return tot ? Math.max(0, p.own[data.me] || 0) / tot : null;
  }

  async function mountAll(container, {dataUrl = 'data/', legend: legendEl} = {}) {
    const names = await (await fetch(dataUrl + 'index.json')).json();
    const datas = await Promise.all(names.map(n => fetch(`${dataUrl}${n}.json`).then(r => r.json())));
    datas.sort((a, b) => summarize(b).surviving - summarize(a).surviving);
    if (legendEl && datas.length) {
      // per-repo grey assignment can differ; show a role legend instead of names
      legendEl.innerHTML = `<span><i style="background:${ME}"></i>${datas[0].me}</span>` +
        `<span><i style="background:${OTHERS[0]}"></i>other contributors (shades of grey)</span>`;
    }
    datas.forEach(d => mount(container, d));
  }

  window.GitLanes = {mount, mountAll, summarize};
})();
