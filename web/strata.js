/* trowel · strata view (dependency-free SVG).
 *
 * Strata: every band is the code one person wrote in one month, stacked oldest
 * at the bottom. A band appears when that code lands on the main branch and
 * thins when its lines are later replaced or deleted.
 *
 * Barcode: one stripe per commit in the order it landed, coloured by author;
 * stripe width grows with log(lines changed) so small commits stay visible.
 */
(function () {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const ME = '#000', OTHER = '#a3acb1';
  const tip = () => document.getElementById('tip');
  const fmt = n => n >= 10000 ? Math.round(n / 1000) + 'k' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
  const date = (t, o) => new Date(t * 1000).toLocaleDateString('en-US', o || {year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC'});
  const monthName = m => { const [y, mo] = m.split('-').map(Number); return date(Date.UTC(y, mo - 1, 15) / 1000, {year: 'numeric', month: 'short', timeZone: 'UTC'}); };
  const esc = s => String(s).replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));
  const first = name => name.split(' ')[0];

  function el(tag, attrs, parent) {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }

  function showTip(ev, html) {
    const t = tip();
    t.innerHTML = html; t.hidden = false;
    const pad = 14, w = t.offsetWidth, h = t.offsetHeight;
    let x = ev.clientX + pad, y = ev.clientY + pad;
    if (x + w > innerWidth - 8) x = ev.clientX - w - pad;
    if (y + h > innerHeight - 8) y = ev.clientY - h - pad;
    t.style.left = x + 'px'; t.style.top = y + 'px';
  }
  const hideTip = () => { tip().hidden = true; };

  function responsive(holder, draw) {
    let w = 0;
    const go = () => { const nw = holder.clientWidth; if (nw && nw !== w) { w = nw; holder.innerHTML = ''; draw(w); } };
    new ResizeObserver(go).observe(holder);
    go();
  }

  // ------------------------------------------------------------------ barcode
  function barcode(holder, data) {
    const cs = data.commits.filter(c => !c.merge && ((c.added || 0) + removedTotal(c)) > 0);
    responsive(holder, W => {
      const H = 16;
      const weights = cs.map(c => Math.log1p((c.added || 0) + removedTotal(c)));
      const gap = cs.length * 1.5 < W / 3 ? 1 : 0;
      const k = (W - gap * (cs.length - 1)) / weights.reduce((a, b) => a + b, 0);
      const svg = el('svg', {width: W, height: H, role: 'img',
        'aria-label': `${data.name}: ${cs.length} commits, ${cs.filter(c => c.author === data.me).length} by ${data.me}`}, holder);
      let x = 0;
      cs.forEach((c, i) => {
        const w = weights[i] * k;
        const r = el('rect', {x, y: 0, width: Math.max(w, .5), height: H, fill: c.author === data.me ? ME : OTHER}, svg);
        r.addEventListener('mousemove', ev => showTip(ev,
          `${esc(c.subject)}<div class="m">${esc(c.author)} · ${date(c.land)} · +${fmt(c.added || 0)} −${fmt(removedTotal(c))}</div>`));
        r.addEventListener('mouseleave', hideTip);
        x += w + gap;
      });
    });
  }
  const removedTotal = c => Object.values(c.removed || {}).reduce((a, [n]) => a + n, 0);

  // ------------------------------------------------------------------- strata
  function strata(holder, data) {
    if (!data.strata.length) return;
    const MIN_SPAN = 14 * 86400;
    const last = data.strata[data.strata.length - 1];
    const tEnd = Math.max(last.t, data.strata[0].t + MIN_SPAN);
    const pts = [...data.strata, {...last, t: tEnd}];
    // stack layers in the order they were deposited (first landed), oldest at the bottom
    const born = {};
    pts.forEach((p, j) => { for (const k in p.v) if (p.v[k] > 0 && !(k in born)) born[k] = j; });
    const keys = Object.keys(born).sort((a, b) => born[a] - born[b] || (a < b ? -1 : 1));
    const stacks = pts.map(p => {   // per point: cumulative tops, bottom-up
      let acc = 0;
      return keys.map(k => (acc += Math.max(0, p.v[k] || 0)));
    });
    const maxTot = Math.max(...stacks.map(s => s[s.length - 1]));
    const t0 = pts[0].t, t1 = pts[pts.length - 1].t;

    responsive(holder, W => {
      // plot height grows with log(size): a 300-line repo is short, a 300k-line one is tall
      const top = 8, bot = 22, right = 0;
      const f = Math.min(1, Math.max(0, (Math.log10(maxTot) - 2) / (Math.log10(3e5) - 2)));
      const ph = Math.round(22 + 70 * f), H = top + ph + bot;
      const x = t => (t1 > t0 ? (t - t0) / (t1 - t0) : 0) * (W - right);
      const y = v => top + ph - (v / maxTot) * ph;
      const xe = j => (j + 1 < pts.length ? x(pts[j + 1].t) : W - right).toFixed(1);  // end of step j
      const svg = el('svg', {width: W, height: H, role: 'img',
        'aria-label': `${data.name}: lines of code by who wrote them and when, over time`}, holder);

      const gridLabels = [];
      // one gridline at a round number
      const nice = niceStep(maxTot);
      for (let v = nice; v <= maxTot; v += nice) {
        el('line', {x1: 0, x2: W - right, y1: y(v), y2: y(v), stroke: '#eef0f1'}, svg);
        gridLabels.push([y(v), fmt(v)]);
      }

      const layers = el('g', {}, svg);
      const paths = keys.map((k, i) => {
        const below = s => (i ? s[i - 1] : 0);
        let d = stepLine(pts, j => stacks[j][i], x, y);
        for (let j = pts.length - 1; j >= 0; j--) {
          const yb = y(below(stacks[j])).toFixed(1);
          d += `L${xe(j)},${yb}L${x(pts[j].t).toFixed(1)},${yb}`;
        }
        const who = k.split('|')[0];
        return el('path', {d: d + 'Z', fill: who === data.me ? ME : OTHER}, layers);
      });
      // white seams between layers
      const seams = el('g', {fill: 'none', stroke: '#fff', 'stroke-width': .8, 'stroke-linejoin': 'round'}, svg);
      keys.forEach((k, i) => {
        if (i === keys.length - 1) return;
        el('path', {d: stepLine(pts, j => stacks[j][i], x, y)}, seams);
      });
      el('line', {x1: 0, x2: W - right, y1: top + ph, y2: top + ph, stroke: '#000', 'stroke-width': .75}, svg);
      for (const [gy, label] of gridLabels)   // drawn over the layers, with a white halo
        el('text', {x: 3, y: gy - 3, class: 'halo'}, svg).textContent = label;
      if (!gridLabels.length)                  // small repos: label the peak instead
        el('text', {x: 3, y: top + 9, class: 'halo'}, svg).textContent = fmt(maxTot);
      ticks(svg, t0, t1, x, top + ph, W);

      // hover: identify the band under the cursor
      const guide = el('line', {y1: top, y2: top + ph, stroke: '#000', 'stroke-width': .5, 'stroke-dasharray': '2 2', visibility: 'hidden'}, svg);
      const hit = el('rect', {x: 0, y: top, width: W, height: ph, fill: 'transparent'}, svg);
      hit.addEventListener('mousemove', ev => {
        const r = svg.getBoundingClientRect();
        const mx = ev.clientX - r.left, my = ev.clientY - r.top;
        let j = 0;
        while (j + 1 < pts.length && x(pts[j + 1].t) <= mx) j++;
        const v = maxTot * (top + ph - my) / ph;
        const i = stacks[j].findIndex(s => s >= v);
        guide.setAttribute('x1', x(pts[j].t)); guide.setAttribute('x2', x(pts[j].t));
        guide.setAttribute('visibility', 'visible');
        paths.forEach((p, n) => p.setAttribute('opacity', i < 0 || n === i ? 1 : .35));
        if (i < 0) { hideTip(); return; }
        const [who, m] = keys[i].split('|');
        const now = Math.max(0, pts[j].v[keys[i]] || 0);
        const peak = Math.max(...pts.map(p => p.v[keys[i]] || 0));
        showTip(ev, `<b>${esc(who)}</b>, written ${monthName(m)}<div>${fmt(now)} lines` +
          (peak > now ? ` <span class="m">of ${fmt(peak)}</span>` : '') +
          `</div><div class="m">as of ${date(pts[j].t)}</div>`);
      });
      hit.addEventListener('mouseleave', () => {
        hideTip(); guide.setAttribute('visibility', 'hidden');
        paths.forEach(p => p.removeAttribute('opacity'));
      });
    });
  }

  // step-after polyline: value j holds from pts[j].t until pts[j+1].t
  function stepLine(pts, val, x, y) {
    let d = '';
    pts.forEach((p, j) => {
      const xx = x(p.t).toFixed(1), yy = y(val(j)).toFixed(1);
      d += j ? `L${xx},${y(val(j - 1)).toFixed(1)}L${xx},${yy}` : `M${xx},${yy}`;
    });
    const last = pts.length - 1;
    return d + `L${x(pts[last].t).toFixed(1)},${y(val(last)).toFixed(1)}`;
  }

  function niceStep(max) {
    const raw = max / 2, p = 10 ** Math.floor(Math.log10(raw));
    return [1, 2, 5, 10].map(m => m * p).find(s => s >= raw) || raw;
  }

  function ticks(svg, t0, t1, x, yb, W) {
    const d = new Date(t0 * 1000);
    const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
    const months = [];
    for (; m.getTime() / 1000 <= t1; m.setUTCMonth(m.getUTCMonth() + 1)) months.push(new Date(m));
    const step = Math.max(1, Math.ceil(months.length / 6));
    let lastX = -1e9;
    months.forEach((mm, i) => {
      const xm = x(mm.getTime() / 1000);
      el('line', {x1: xm, x2: xm, y1: yb, y2: yb + 4, stroke: '#999'}, svg);
      if (i % step || xm - lastX < 48) return;
      lastX = xm;
      const label = mm.toLocaleDateString('en-US', {month: 'short', timeZone: 'UTC'}) +
        (mm.getUTCMonth() === 0 || i === 0 ? ' ' + mm.getUTCFullYear() : '');
      const anchor = xm < 28 ? 'start' : xm > W - 28 ? 'end' : 'middle';   // keep edge labels inside
      el('text', {x: anchor === 'start' ? Math.max(xm, 0) : anchor === 'end' ? Math.min(xm, W) : xm,
                  y: yb + 16, 'text-anchor': anchor}, svg).textContent = label;
    });
  }

  // -------------------------------------------------------------------- mount
  async function mountAll({dataUrl = '../data/'} = {}) {
    const names = await (await fetch(dataUrl + 'index.json')).json();
    const datas = await Promise.all(names.map(n => fetch(`${dataUrl}${n}.json`).then(r => r.json())));
    if (!datas.length) return;
    document.getElementById('me-name').textContent = datas[0].me;

    const groups = [];
    for (const d of datas) {   // keep config order, bucket by group
      const g = d.group || '';
      (groups.find(x => x.name === g) || (groups.push({name: g, items: []}), groups[groups.length - 1])).items.push(d);
    }
    const bc = document.getElementById('barcodes');
    const st = document.getElementById('strata');
    const span = pts => [pts[0].t, pts[pts.length - 1].t]
      .map(t => date(t, {month: 'short', year: 'numeric', timeZone: 'UTC'}))
      .filter((v, i, a) => a.indexOf(v) === i).join(' – ');
    const title = d => d.url ? `<a href="${esc(d.url)}" target="_blank" rel="noopener">${esc(d.name)}</a>` : esc(d.name);

    for (const g of groups) {
      if (g.name) {
        bc.insertAdjacentHTML('beforeend', `<h3>${esc(g.name)}</h3>`);
        st.insertAdjacentHTML('beforeend', `<h3>${esc(g.name)}</h3>`);
      }
      const grid = document.createElement('div');
      grid.className = 'st-grid';
      st.appendChild(grid);
      for (const d of g.items) {
        const row = document.createElement('div');
        row.className = 'bc-row';
        row.innerHTML = `<span class="bc-name">${title(d)}</span><div></div>`;
        bc.appendChild(row);
        barcode(row.lastElementChild, d);

        const card = document.createElement('section');
        card.className = 'st-repo';
        card.innerHTML = `<div class="st-head"><span class="st-name">${title(d)}</span>
          <span class="st-span">${span(d.strata)}</span></div><div></div>`;
        grid.appendChild(card);
        strata(card.lastElementChild, d);
      }
    }
  }

  window.Strata = {mountAll};
})();
