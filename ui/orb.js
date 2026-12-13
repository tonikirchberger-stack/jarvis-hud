/* The JARVIS orb — a golden holographic sphere drawn on canvas.

   Hundreds of glowing arc segments on great circles, small data panels and
   sparks, rotating in 3D around a bright swirling core. It reacts to state:
     idle       slow, warm, calm
     listening  brighter and swells with your voice (window.JLVL)
     running    spins up, core swirls fast
     speaking   pulses
     error      turns red                                                     */
(() => {
  const cv = document.getElementById('mCanvas');
  if (!cv) return;
  const ctx = cv.getContext('2d');
  let W = 0, H = 0, R = 0, dpr = 1;

  function size(){
    dpr = Math.min(2, window.devicePixelRatio || 1);
    const r = cv.getBoundingClientRect();
    W = cv.width = Math.max(1, Math.round(r.width * dpr));
    H = cv.height = Math.max(1, Math.round(r.height * dpr));
    R = Math.min(W, H) * 0.4;
  }
  addEventListener('resize', size);
  size();

  const rnd = (a, b) => a + Math.random() * (b - a);
  const TAU = Math.PI * 2;

  // arcs on randomly tilted circles (the "shell" of the sphere)
  const arcs = Array.from({length: 320}, () => {
    const outer = Math.random() < 0.7;
    return {
      ax: rnd(0, TAU), ay: rnd(0, TAU),
      r: outer ? rnd(0.8, 1.12) : rnd(0.3, 0.8),
      start: rnd(0, TAU), len: rnd(0.15, outer ? 1.4 : 2.6),
      spd: rnd(-0.45, 0.45), w: rnd(0.7, 3), a: rnd(0.4, 1),
      dashed: Math.random() < 0.45, hue: rnd(30, 46)
    };
  });
  // little rectangles riding the surface ("data panels"), in clusters
  const panels = [];
  for (let c = 0; c < 46; c++){
    const th = rnd(0, TAU), ph = Math.acos(rnd(-1, 1)), r = rnd(0.5, 1.08), hue = rnd(32, 48);
    for (let i = 0, n = Math.round(rnd(2, 7)); i < n; i++)
      panels.push({th: th + rnd(-0.12, 0.12), ph: ph + rnd(-0.1, 0.1), r,
                   w: rnd(3, 18), h: rnd(1.5, 8), a: rnd(0.35, 1), hue});
  }
  // sparks
  const sparks = Array.from({length: 420}, () => ({
    th: rnd(0, TAU), ph: Math.acos(rnd(-1, 1)), r: rnd(0.2, 1.25),
    s: rnd(0.4, 1.7), tw: rnd(0, TAU), hue: rnd(34, 52)
  }));

  // rotation helpers
  function rotX(p, a){ const c = Math.cos(a), s = Math.sin(a); return [p[0], p[1]*c - p[2]*s, p[1]*s + p[2]*c]; }
  function rotY(p, a){ const c = Math.cos(a), s = Math.sin(a); return [p[0]*c + p[2]*s, p[1], -p[0]*s + p[2]*c]; }
  function sph(th, ph, r){ return [r*Math.sin(ph)*Math.cos(th), r*Math.cos(ph), r*Math.sin(ph)*Math.sin(th)]; }

  // smoothed parameters
  const P = {speed: 0.12, bright: 0.75, scale: 1, swirl: 0.6, hueShift: 0, white: 0};
  let rot = 0, t0 = performance.now(), last = t0;

  function target(t){
    const b = document.body.classList;
    const lvl = Math.min(1, window.JLVL || 0);
    if (b.contains('error'))     return {speed: 0.1, bright: 0.8, scale: 0.97, swirl: 0.4, hueShift: -38, white: 0};
    if (b.contains('speaking'))  return {speed: 0.3, bright: 1.05 + 0.18*Math.sin(t*8.5), scale: 1.02 + 0.025*Math.sin(t*8.5), swirl: 1.4, hueShift: 0, white: 0.15};
    if (b.contains('listening')) return {speed: 0.2, bright: 0.95 + lvl*0.6, scale: 1 + lvl*0.13, swirl: 1, hueShift: 4, white: 0.25 + lvl*0.4};
    if (b.contains('running'))   return {speed: 0.75, bright: 1.05, scale: 1.01, swirl: 3.2, hueShift: 0, white: 0.1};
    return {speed: 0.12, bright: 0.85, scale: 1, swirl: 0.6, hueShift: 0, white: 0.05};
  }

  function col(h, l, a){ return `hsla(${h + P.hueShift},100%,${l}%,${a})`; }

  function frame(now){
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    const t = (now - t0) / 1000;
    const tg = target(t);
    const k = 1 - Math.pow(0.0015, dt);                       // smoothing
    for (const key in P) P[key] += (tg[key] - P[key]) * k;
    rot += P.speed * dt;

    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, W, H);
    const cx = W/2, cy = H/2, RR = R * P.scale;
    const tilt = -0.35 + Math.sin(t*0.13)*0.08;
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';

    // soft halo
    const halo = ctx.createRadialGradient(cx, cy, 0, cx, cy, RR*1.5);
    halo.addColorStop(0, col(38, 55, 0.16*P.bright));
    halo.addColorStop(0.45, col(34, 45, 0.07*P.bright));
    halo.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = halo; ctx.fillRect(0, 0, W, H);

    const proj = (p) => {
      let q = rotY(p, rot); q = rotX(q, tilt);
      const persp = 1 / (1 - q[2]*0.28);
      return [cx + q[0]*RR*persp, cy + q[1]*RR*persp, q[2]];
    };

    // arcs — one path per arc (fast), shaded by the depth of its midpoint
    for (const a of arcs){
      const st = a.start + t*a.spd;
      const n = Math.max(3, Math.ceil(a.len * 14));
      ctx.beginPath();
      let prev = null, dsum = 0;
      for (let i = 0; i <= n; i++){
        const u = st + a.len * i / n;
        let p = [Math.cos(u)*a.r, Math.sin(u)*a.r, 0];
        p = rotX(p, a.ax); p = rotY(p, a.ay);
        const q = proj(p);
        dsum += q[2];
        if (prev && (!a.dashed || i % 2)){ ctx.moveTo(prev[0], prev[1]); ctx.lineTo(q[0], q[1]); }
        prev = q;
      }
      const depth = (dsum/(n+1) + 1.1) / 2.2;                // 0 back … 1 front
      const al = Math.min(1, a.a * (0.3 + 0.7*depth) * P.bright);
      const L = 55 + depth*18 + P.white*25;
      ctx.strokeStyle = col(a.hue, L, al*0.22); ctx.lineWidth = a.w*4.5*dpr; ctx.stroke();
      ctx.strokeStyle = col(a.hue, Math.min(92, L+12), al); ctx.lineWidth = a.w*dpr; ctx.stroke();
    }

    // data panels
    for (const p of panels){
      const q = proj(sph(p.th + t*0.05, p.ph, p.r));
      const depth = (q[2] + 1.1) / 2.2;
      ctx.fillStyle = col(p.hue, 58 + depth*20 + P.white*20, p.a*(0.2 + 0.8*depth)*P.bright*0.7);
      ctx.fillRect(q[0], q[1], p.w*dpr*(0.6+depth*0.6), p.h*dpr*(0.6+depth*0.6));
    }

    // sparks
    for (const s of sparks){
      const q = proj(sph(s.th - t*0.03, s.ph, s.r));
      const depth = (q[2] + 1.1) / 2.2;
      const tw = 0.5 + 0.5*Math.sin(t*3 + s.tw);
      ctx.fillStyle = col(s.hue, 70 + P.white*25, (0.15 + 0.85*tw)*(0.3+0.7*depth)*P.bright);
      const z = s.s*dpr*(0.6 + depth);
      ctx.fillRect(q[0]-z/2, q[1]-z/2, z, z);
    }

    // swirling core
    for (let i = 0; i < 10; i++){
      const rr = RR * (0.07 + i*0.05);
      const a0 = t * P.swirl * (1.6 - i*0.15) + i*1.7;
      const len = 1.1 + (i % 3)*0.6;
      ctx.strokeStyle = col(40, 70 + P.white*20, 0.55*P.bright); ctx.lineWidth = (3.2 - i*0.3)*dpr;
      ctx.beginPath(); ctx.arc(cx, cy, rr, a0, a0 + len); ctx.stroke();
      ctx.strokeStyle = col(42, 60, 0.12*P.bright); ctx.lineWidth = 10*dpr;
      ctx.beginPath(); ctx.arc(cx, cy, rr, a0, a0 + len); ctx.stroke();
    }
    const core = ctx.createRadialGradient(cx, cy, 0, cx, cy, RR*0.16);
    core.addColorStop(0, `rgba(255,250,225,${0.95*Math.min(1, P.bright)})`);
    core.addColorStop(0.35, col(42, 65, 0.6*P.bright));
    core.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = core;
    ctx.beginPath(); ctx.arc(cx, cy, RR*0.16, 0, TAU); ctx.fill();

    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();
