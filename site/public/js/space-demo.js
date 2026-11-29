// The hero's paddock space: two agents and you, each with a cua-driver-style cursor. builder fills in
// an order in one tab, tester runs a component's tests in the other, and your cursor drifts as you
// watch. Cursors glide on arcs, ripple on clicks and say what they are doing. With reduced motion
// the window shows the finished state and the cursors rest beside what they last touched.
const win = document.querySelector('[data-space-demo]');
if (win) {
  const $ = s => win.querySelector(`[data-t="${s}"]`);
  const cur = who => win.querySelector(`.acur[data-who="${who}"]`);
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let visible = true;
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; }).observe(win);
  const waitVisible = async () => { while (!visible || document.hidden) await sleep(400); };

  const pos = new Map();
  const place = (c, x, y) => { pos.set(c, [x, y]); c.classList.toggle('is-flip', x > win.clientWidth - 110); c.style.setProperty('--x', `${x}px`); c.style.setProperty('--y', `${y}px`); };
  const at = (el, fx = 0.5, fy = 0.6) => {
    const w = win.getBoundingClientRect(), r = el.getBoundingClientRect();
    return [r.left - w.left + r.width * fx, r.top - w.top + r.height * fy];
  };
  const shown = el => el && el.getClientRects().length > 0;
  const ease = t => t < .5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;

  // a curved glide: a quadratic Bézier whose control point sits off the straight line, like cua's arc
  const glide = (c, [x1, y1], ms = 750) => new Promise(done => {
    const [x0, y0] = pos.get(c) || [x1 - 60, y1 + 60];
    const dx = x1 - x0, dy = y1 - y0, len = Math.hypot(dx, dy) || 1;
    const bend = Math.min(80, len * 0.25);
    const cx = (x0 + x1) / 2 - (dy / len) * bend, cy = (y0 + y1) / 2 + (dx / len) * bend;
    const t0 = performance.now();
    let over = false;
    const finish = () => { if (over) return; over = true; place(c, x1, y1); done(); };
    const step = now => {
      if (over) return;
      const t = Math.min(1, (now - t0) / ms), k = ease(t), u = 1 - k;
      place(c, u * u * x0 + 2 * u * k * cx + k * k * x1, u * u * y0 + 2 * u * k * cy + k * k * y1);
      t < 1 ? requestAnimationFrame(step) : finish();
    };
    requestAnimationFrame(step);
    setTimeout(finish, ms + 120); // a throttled or frameless page still arrives
  });
  const say = (c, text) => { const a = c.querySelector('.acur__act'); a.textContent = text; a.classList.toggle('is-on', !!text); };
  const click = async (c, el) => {
    const [x, y] = pos.get(c);
    const r = document.createElement('span');
    r.className = 'ripple'; r.style.left = `${x}px`; r.style.top = `${y}px`;
    r.style.setProperty('--c1', getComputedStyle(c).getPropertyValue('--c1'));
    win.querySelector('.cursors').append(r);
    c.classList.add('is-click'); el?.classList.add('is-press');
    await sleep(140);
    c.classList.remove('is-click'); el?.classList.remove('is-press');
    setTimeout(() => r.remove(), 700);
  };
  const type = async (el, text) => { for (const ch of text) { el.textContent += ch; await sleep(55 + Math.random() * 50); } };

  const reset = () => {
    $('status').textContent = 'Packed'; $('track').textContent = ''; $('saved').classList.remove('is-on');
  };

  async function builder(c) {
    for (;;) {
      await waitVisible();
      reset();
      say(c, 'click'); await glide(c, at($('track'), .3)); await click(c, $('track'));
      $('track').classList.add('is-focus');
      say(c, 'type_text'); await type($('track'), '1Z 999 AA1 0123');
      $('track').classList.remove('is-focus');
      say(c, 'select'); await glide(c, at($('status'), .4)); await click(c, $('status')); await sleep(250);
      $('status').textContent = 'Shipped';
      say(c, 'click'); await glide(c, at($('save'))); await click(c, $('save'));
      $('saved').classList.add('is-on'); say(c, 'verify_state'); await sleep(1800);
      say(c, ''); await glide(c, at($('status'), .85, 1.6), 900); await sleep(1600);
    }
  }
  async function tester(c) {
    for (;;) {
      await waitVisible();
      if (!shown($('sw'))) { await sleep(2000); continue; }
      $('result').textContent = '';
      say(c, 'click'); await glide(c, at($('sw'), .3)); await click(c, $('sw'));
      $('sw').classList.toggle('is-on'); $('preview').classList.toggle('is-off', $('sw').classList.contains('is-on'));
      await sleep(500);
      say(c, 'select'); await glide(c, at($('size'))); await click(c, $('size'));
      const small = $('size').textContent === 'medium';
      $('size').textContent = small ? 'small' : 'medium'; $('preview').classList.toggle('is-small', small);
      await sleep(400);
      say(c, 'click'); await glide(c, at($('run'))); await click(c, $('run'));
      $('result').textContent = 'running…'; await sleep(900); $('result').textContent = '4 passed';
      say(c, ''); await sleep(1500);
      await glide(c, at($('preview'), .8, 1.3), 900); await sleep(1200);
    }
  }
  async function you(c) {
    const spots = [[.55, .2], [.35, .35], [.62, .45], [.45, .28]];
    for (let i = 0; ; i++) {
      await waitVisible();
      const w = win.getBoundingClientRect(), [fx, fy] = spots[i % spots.length];
      await glide(c, [w.width * fx, w.height * fy], 1400);
      await sleep(2200 + Math.random() * 1500);
    }
  }

  const run = { builder, tester, you };
  if (reduce) {
    $('status').textContent = 'Shipped'; $('track').textContent = '1Z 999 AA1 0123'; $('saved').classList.add('is-on');
    $('result').textContent = '4 passed';
    for (const [who, el, fx, fy] of [['builder', $('save'), .5, .6], ['tester', $('run'), .5, .6], ['you', $('preview'), .3, -1]]) {
      const c = cur(who); if (shown(el)) { place(c, ...at(el, fx, fy)); c.classList.add('is-on'); }
    }
  } else {
    const start = () => {
      for (const who of Object.keys(run)) {
        const c = cur(who);
        const w = win.getBoundingClientRect();
        place(c, w.width * (who === 'tester' ? .9 : .3), w.height * .95);
        c.classList.add('is-on');
        sleep(who === 'tester' ? 700 : who === 'you' ? 1400 : 0).then(() => run[who](c));
      }
    };
    document.fonts?.ready ? document.fonts.ready.then(() => setTimeout(start, 600)) : setTimeout(start, 900);
  }
}
