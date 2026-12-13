/* Double-clap wake.

   Clap twice (between ~0.15 and 0.9 s apart) and JARVIS starts listening, the
   same as clicking the orb. Clap twice while he's idle in a conversation and
   the conversation ends.

   Uses its own raw mic stream (no noise suppression — that would flatten the
   claps). A clap must be: a sharp jump in level, mostly high-frequency, and
   gone again within ~170 ms. Speech, knocks and music beats mostly fail one of
   those three. Each detected clap is written to the Action Log so it can be
   tuned. */
(() => {
  const C = {
    PEAK: 0.1,         // minimum sample peak for a clap (also ≥ 14× the room's noise)
    RISE: 0.35,        // previous frame must be below this share of the clap's level
    HF: 0.38,          // share of energy above ~2 kHz
    DECAY_MS: 170,     // must fall back within this time
    GAP_MIN: 150, GAP_MAX: 900,
    COOLDOWN: 1500
  };
  let actx = null, an = null, buf, freq, timer = null, started = false;
  let floor = 0.01, prevRms = 0, cand = null, claps = [], coolUntil = 0;

  function attach(ctx, source){
    actx = ctx;
    an = ctx.createAnalyser(); an.fftSize = 512; an.smoothingTimeConstant = 0;
    buf = new Float32Array(an.fftSize); freq = new Uint8Array(an.frequencyBinCount);
    source.connect(an);
    clearInterval(timer); timer = setInterval(tick, 10);
  }

  function hfShare(){
    an.getByteFrequencyData(freq);
    const binHz = actx.sampleRate / an.fftSize, cut = Math.round(2000 / binHz);
    let lo = 0, hi = 0;
    for (let i = 1; i < freq.length; i++){ const e = freq[i] * freq[i]; if (i < cut) lo += e; else hi += e; }
    return hi / Math.max(1, lo + hi);
  }

  function tick(){
    if (!an) return;
    an.getFloatTimeDomainData(buf);
    let peak = 0, s = 0;
    for (let i = 0; i < buf.length; i++){ const v = buf[i]; s += v*v; const a = v < 0 ? -v : v; if (a > peak) peak = a; }
    const rms = Math.sqrt(s / buf.length), t = performance.now();

    if (cand){
      // a candidate is a clap only if it dies away quickly
      if (rms < cand.rms * 0.3){ clap(cand.t, cand); cand = null; }
      else if (t - cand.t > C.DECAY_MS){ cand = null; }       // sustained → speech/noise
    } else if (peak > Math.max(C.PEAK, floor * 14) && prevRms < rms * C.RISE){
      const hf = hfShare();
      if (hf > C.HF) cand = {t, rms, peak, hf};
    }
    if (!cand && rms < floor * 3) floor = floor * 0.995 + rms * 0.005;   // track room noise
    prevRms = rms;
  }

  function clap(t, c){
    claps = claps.filter(x => t - x < C.GAP_MAX);
    claps.push(t);
    window.log?.('voice', 'CLAP', `Klatschen ${claps.length >= 2 ? '2/2' : '1/2'} · peak ${c.peak.toFixed(2)} · hf ${c.hf.toFixed(2)}`);
    if (claps.length >= 2){
      const gap = claps[claps.length-1] - claps[claps.length-2];
      claps = [];
      if (gap >= C.GAP_MIN && t > coolUntil){
        coolUntil = t + C.COOLDOWN;
        if (testFired !== null) testFired++; else doubleClap();
      }
    }
  }

  function doubleClap(){
    const busy = typeof running !== 'undefined' && running;
    const talking = document.body.classList.contains('speaking');
    if (!convo){
      window.log?.('voice', 'CLAP', 'Doppelklatschen — ich höre zu');
      document.querySelector('#mHint')?.classList.add('gone');
      micToggle();
    } else if (!busy && !talking){
      window.log?.('voice', 'CLAP', 'Doppelklatschen — Gespräch beendet');
      stopConvo();
    }
  }

  async function start(){
    if (started) return; started = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({audio: {
        echoCancellation: false, noiseSuppression: false, autoGainControl: false}});
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      attach(ctx, ctx.createMediaStreamSource(stream));
      if (ctx.state !== 'running'){
        // browser wants one click/key first; resume on the first one
        const go = () => ctx.resume();
        addEventListener('pointerdown', go, {once: true});
        addEventListener('keydown', go, {once: true});
        window.log?.('voice', 'CLAP', 'Klatsch-Erkennung wartet auf einen Klick ins Fenster');
      } else window.log?.('voice', 'CLAP', 'Klatsch-Erkennung aktiv — zweimal klatschen');
    } catch (e){
      started = false;
      window.log?.('error', 'CLAP', 'kein Mikrofon für die Klatsch-Erkennung');
    }
  }

  // test hook: run a synthetic clip through the same detector, report how many
  // double-claps it saw, then hand the detector back to the live mic
  let testFired = null;
  window.__clapTest = async (spec) => {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    await ctx.resume();
    const sr = ctx.sampleRate, len = Math.round(sr * spec.seconds), b = ctx.createBuffer(1, len, sr), d = b.getChannelData(0);
    for (const ev of spec.events){
      const s0 = Math.round(ev.at * sr), n = Math.round(ev.dur * sr);
      for (let i = 0; i < n && s0+i < len; i++){
        const env = ev.decay ? Math.exp(-i / (sr * ev.decay)) : 1;
        const x = ev.tone ? Math.sin(2*Math.PI*ev.tone*i/sr) : (Math.random()*2-1);
        d[s0+i] += ev.amp * env * x;
      }
    }
    const src = ctx.createBufferSource(); src.buffer = b;
    const live = {actx, an, buf, freq};
    testFired = 0;
    attach(ctx, src); claps = []; cand = null; coolUntil = 0; prevRms = 0; floor = 0.01;
    src.start();
    await new Promise(r => setTimeout(r, spec.seconds * 1000 + 300));
    const n = testFired; testFired = null;
    clearInterval(timer); ctx.close();
    ({actx, an, buf, freq} = live); claps = []; cand = null;
    if (an) timer = setInterval(tick, 10);
    return n;
  };

  // start: right away if the mic is already allowed, otherwise on first interaction
  (async () => {
    let granted = false;
    try { granted = (await navigator.permissions.query({name: 'microphone'})).state === 'granted'; } catch(_){}
    if (granted) start();
    else {
      const go = () => start();
      addEventListener('pointerdown', go, {once: true});
      addEventListener('keydown', go, {once: true});
    }
  })();
  window.clapStart = start;
})();
