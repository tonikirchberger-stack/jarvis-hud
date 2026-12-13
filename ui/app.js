/* JARVIS Live HUD — drives Claude Code, streams its telemetry.

   The brain is your own `claude` CLI (Path A), so whatever MCP connectors and
   skills you've configured are live. This file only streams and renders. */
const $ = s => document.querySelector(s);
const RT = {tts:false, stt:false, lang:'de-DE', wake:'jarvis', followup:8};

/* ── wake word ──
   Voice turns are only sent if they contain "Jarvis" (or a common mishearing),
   or if they come within RT.followup seconds after JARVIS finished answering —
   so a real back-and-forth still works, but room chatter is ignored. */
let followUntil = 0, turnSeq = 0;
function wakeRe(){
  if (RT.wake === 'jarvis')
    return /\b(jarvis|jarwis|javis|jervis|jarvie|jarviz|charvis|scharwis|dschar?wis|tschar?wis|dsch?arvis)\b/i;
  return new RegExp('\\b' + RT.wake.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i');
}
function wakeOk(text){
  if (!RT.wake) return true;
  if (performance.now() < followUntil) return true;
  return wakeRe().test(text);
}
function openFollowup(sec){
  sec = sec ?? RT.followup;
  if (sec > 0) followUntil = Math.max(followUntil, performance.now() + sec * 1000);
}
function ignoredHint(){
  if (typeof showCaption === 'function') showCaption('Sag „Jarvis, …“ — dann höre ich.', false);
}
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

// ── reactor ticks ──
(() => {
  const g = $('#ticks480');
  for (let i = 0; i < 96; i++){
    const a = (i/96) * Math.PI*2, maj = i % 8 === 0;
    const r0 = maj ? 226 : 230, r1 = 238;
    const l = document.createElementNS('http://www.w3.org/2000/svg','line');
    l.setAttribute('x1', 240+Math.cos(a)*r0); l.setAttribute('y1', 240+Math.sin(a)*r0);
    l.setAttribute('x2', 240+Math.cos(a)*r1); l.setAttribute('y2', 240+Math.sin(a)*r1);
    if (maj) l.setAttribute('class','maj');
    g.appendChild(l);
  }
})();

const now = () => new Date().toLocaleTimeString('en-GB', {hour12:false});
const rid = () => 'run_' + (crypto.randomUUID ? crypto.randomUUID().replace(/-/g,'').slice(0,24)
                                              : Math.random().toString(16).slice(2,14));
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));

// ── reactor state ──
function setState(cls, word, sub){
  const speaking = document.body.classList.contains('speaking');
  document.body.className = cls + (speaking ? ' speaking' : '');
  if (word) $('#stword').textContent = word;
  if (sub != null) $('#strun').textContent = sub;
}
function setTag(cls, text){ const t=$('#rtag'); t.className='rtag '+cls; t.textContent=text; }

// ── action log ──
function log(kind, label, msg, jsonHtml){
  const e = document.createElement('div');
  e.className = 'entry k-' + kind;
  e.innerHTML = `<div class="top"><span class="ts">${now()}</span>`
    + `<span class="kind">${esc(label)}</span></div>`
    + (msg ? `<div class="msg">${esc(msg)}</div>` : '')
    + (jsonHtml ? `<div class="jsonblk">${jsonHtml}</div>` : '');
  const box = $('#log');
  box.insertBefore(e, box.firstChild);
  while (box.children.length > 40) box.removeChild(box.lastChild);
}
function usageBlock(u){
  const row = (k,v) => `  <span class="k">"${k}"</span>: <span class="v">${v}</span>`;
  return `{\n  <span class="k">"usage"</span>: {\n`
    + [row('input_tokens', u.input_tokens), row('output_tokens', u.output_tokens),
       row('total_tokens', u.total_tokens)].join(',\n')
    + `\n  }\n}`;
}

// ── the run ──
let running = false, answer = '', firstDelta = false, speakDone = Promise.resolve();
let curAbort = null;                 // aborts the in-flight run when you interrupt

async function transmit(message, opts = {}){
  if (!message.trim()) return false;
  if (running){
    // don't silently swallow it — say so, so it never looks like nothing happened
    log('note','BUSY',`still working — "${message.slice(0,40)}" not sent. Wait, or press Esc to cancel.`);
    return false;
  }
  running = true; answer = ''; firstDelta = false; sqReset();

  const fresh = /^\/new\b/.test(message.trim());
  const id = rid();
  setState('running', 'RUNNING', id.slice(0,20) + '…');
  setTag('run', 'RUNNING');
  $('#response').innerHTML = '<span class="cur"></span>';
  log('run', 'RUN', `started ${id}; uplink cleared`);

  // visible elapsed counter — a slow answer should never look like a dead screen
  const t0 = performance.now();
  const tick = setInterval(() => {
    if (!running) return;
    const s = ((performance.now()-t0)/1000).toFixed(1);
    if (!answer) $('#strun').textContent = `thinking… ${s}s`;
  }, 200);

  const ctl = curAbort = new AbortController();
  try {
    const res = await fetch('/api/run', {
      method:'POST', headers:{'content-type':'application/json'},
      body: JSON.stringify({message, fresh, task_id: opts.taskId, shown: opts.shown}),
      signal: ctl.signal
    });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (true){
      const {value, done} = await reader.read();
      if (done) break;
      buf += dec.decode(value, {stream:true});
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0){
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) handle(JSON.parse(line));
      }
    }
  } catch (e){
    if (ctl.signal.aborted){
      log('note', 'INTERRUPT', 'Antwort abgebrochen — du hast angefangen zu reden');
      if (!document.body.classList.contains('listening')){ setState('', 'STANDBY', 'unterbrochen'); setTag('', 'IDLE'); }
    } else {
      log('error', 'ERROR', String(e).slice(0,200));
      setState('error', 'FAULT', 'stream dropped');
      setTag('err', 'ERROR');
    }
  }
  if (curAbort === ctl) curAbort = null;
  running = false;
  clearInterval(tick);
  window.onRunFinished?.(opts.taskId);
  await speakDone;                 // don't return until Jarvis has finished talking
  if (!ctl.signal.aborted) openFollowup();   // you may answer back without "Jarvis"
  return true;
}

function handle(ev){
  switch (ev.t){
    case 'status':
      if (ev.session_id) sys('session', ev.session_id.slice(0,8));
      if (ev.mcp) setChips(ev.mcp);
      log('status', 'STATUS',
          `core online · tools=${ev.tools} `
          + `mcp=[${(ev.mcp||[]).join(', ')||'—'}] permission=${ev.permission}`);
      break;
    case 'latency':
      log('latency', 'LATENCY', `first token after ${ev.ms}ms`);
      break;
    case 'tool':
      // tools take seconds — say something right away instead of going silent
      if (ev.phase === 'use' && SQ && !SQ.any && !SQ.filler && !answer){
        SQ.filler = true; sqEnqueue('Einen Moment.');
      }
      if (ev.phase === 'use')
        log('tool', 'TOOL', `→ ${ev.name}(${ev.input || ''})`);
      else
        log('tool', 'TOOL', `✓ ${ev.ok===false?'error':'ok'}`);
      break;
    case 'delta':
      answer += ev.text;
      sqFeed(ev.text);
      renderAnswer();
      if (!firstDelta){
        firstDelta = true;
        log('reason', 'REASONING', answer.slice(0, 220));
      }
      break;
    case 'usage':
      log('status', 'COMPLETE', 'run completed', usageBlock(ev));
      break;
    case 'complete':
      setState('done', 'COMPLETE', (ev.ms!=null?`${ev.ms}ms`:'') );
      setTag('done', 'COMPLETE');
      log('complete', 'COMPLETE', ev.ms!=null?`run completed in ${ev.ms}ms`:'run completed');
      renderAnswer(true);
      speakDone = sqFlush();             // transmit() awaits this before re-listening
      break;
    case 'error':
      setState('error', 'FAULT', ev.message?.slice(0,40) || 'error');
      setTag('err', 'ERROR');
      log('error', 'ERROR', ev.message || 'unknown');
      // show it in the panel too, so a failure isn't a silent empty box
      if (!answer) $('#response').innerHTML =
        `<span style="color:var(--red)">⚠ ${esc(ev.message || 'Run failed.')}</span>`;
      else renderAnswer(true);
      speakDone = sqFlush();
      showCaption(ev.message || 'Fehler', true);
      break;
    case 'note':
      log('note', 'NOTE', ev.message || '');
      break;
  }
}

function renderAnswer(finaldone){
  const el = $('#response');
  el.innerHTML = esc(answer) + (finaldone ? '' : '<span class="cur"></span>');
  el.scrollTop = el.scrollHeight;
}

/* ══════════ continuous voice conversation ══════════
   Click VOICE once. From then on: listen → you stop → transcribe → Jarvis
   answers and speaks → it listens again, automatically. No re-clicking between
   turns. Click VOICE again (or press Esc) to end the conversation.

   The mic is deliberately DEAF while Jarvis is thinking or speaking (`suppress`)
   — otherwise it transcribes his own voice through the speakers and talks to
   itself forever. That's why re-arming happens only after he finishes. */
let convo = false, suppress = false;
let micStream=null, recorder=null, chunks=[], actx=null, analyser=null, vdata=null;
let vad=null, spoke=false, loudAt=0, turnStart=0;
let floorSum=0, floorN=0, threshold=0.02, peak=0, calibrating=true;
const SILENCE=700, MIN_TURN_MS=350, MAX_TURN_MS=18000, NO_SPEECH_MS=7000;

// ── voice out ──
let muted = false, player = null, ttsDown = false;

/* Fallback voice: the browser's own speech synthesis. Free, unlimited, always
   available. Used whenever ElevenLabs can't deliver — out of quota, network
   blip, bad key — so Jarvis is never silently mute. */
function browserSpeak(text){
  return new Promise(resolve => {
    if (!window.speechSynthesis) return resolve();
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    const v = speechSynthesis.getVoices();
    const base = RT.lang.slice(0,2).toLowerCase();
    u.lang = RT.lang;
    u.voice = base === 'en'
      ? (v.find(x => /daniel|arthur|george|british/i.test(x.name)) || v.find(x => x.lang === 'en-GB') || v[0])
      : (v.find(x => x.lang === RT.lang && /natural|online|neural/i.test(x.name))   // Edge's natural voices
         || v.find(x => x.lang === RT.lang && /conrad|killian|stefan|male/i.test(x.name))
         || v.find(x => x.lang === RT.lang)
         || v.find(x => x.lang?.toLowerCase().startsWith(base)) || null);
    u.rate = 1.05; u.pitch = 0.95;
    document.body.classList.add('speaking');
    const done = () => { document.body.classList.remove('speaking'); resolve(); };
    u.onend = done; u.onerror = done;
    speechSynthesis.speak(u);
    // Safety net: some browsers never fire onend for long strings.
    setTimeout(() => { if (speechSynthesis.speaking) return; done(); },
               Math.min(30000, 900 + text.length * 70));
  });
}

async function speak(text){
  text = (text||'').trim();
  if (muted || !text) return;
  suppress = true;                                    // go deaf before audio starts
  const spoken = text.length > 700 ? text.slice(0, 680).replace(/\s+\S*$/,'') + '…' : text;

  if (RT.tts && !ttsDown){
    try {
      const r = await fetch('/api/speak', {
        method:'POST', headers:{'content-type':'application/json'},
        body: JSON.stringify({text: spoken})});
      if (!r.ok){
        // read the reason instead of throwing it away
        let why = `HTTP ${r.status}`;
        try { why = (await r.json()).error || why; } catch(_){}
        throw new Error(why);
      }
      const url = URL.createObjectURL(await r.blob());
      if (player) player.pause();
      player = new Audio(url);
      document.body.classList.add('speaking');
      await new Promise((res, rej) => {
        player.onended = () => { URL.revokeObjectURL(url); res(); };
        player.onerror = () => { URL.revokeObjectURL(url); rej(new Error('playback failed')); };
        player.play().catch(rej);                     // autoplay block lands here
      });
      document.body.classList.remove('speaking');
      return;
    } catch (e){
      const why = String(e.message || e);
      const quota = /quota|401|429|unusual activity|exceed/i.test(why);
      if (quota){
        ttsDown = true;                               // stop retrying every turn
        sys('voice', 'quota spent', 'warn');
        $('#p-voice').textContent = 'Voice: ElevenLabs quota spent — browser voice';
        log('error','VOICE', `ElevenLabs out of characters — switching to the browser voice. (${why.slice(0,90)})`);
      } else {
        log('error','VOICE', `ElevenLabs failed (${why.slice(0,90)}) — using browser voice.`);
      }
      document.body.classList.remove('speaking');
    }
  }

  await browserSpeak(spoken);                         // always say something
}

/* ── streamed speech: speak each sentence as soon as it's written ──
   Audio for the next sentence is fetched while the current one plays, so
   JARVIS starts talking after the first sentence, not after the whole answer. */
let SQ = null;
function sqReset(){ SQ = {buf:'', chain: Promise.resolve(), any:false, spoken:0}; }
async function ttsUrl(text){
  if (!RT.tts || ttsDown) return null;
  try {
    const r = await fetch('/api/speak', {method:'POST', headers:{'content-type':'application/json'},
                                         body: JSON.stringify({text})});
    if (!r.ok){
      let why = `HTTP ${r.status}`; try { why = (await r.json()).error || why; } catch(_){}
      if (/quota|401|429|unusual activity|exceed/i.test(why)){
        ttsDown = true; log('error','VOICE',`ElevenLabs out of characters — browser voice. (${why.slice(0,90)})`);
      } else log('error','VOICE',`ElevenLabs failed (${why.slice(0,90)}) — browser voice.`);
      return null;
    }
    return URL.createObjectURL(await r.blob());
  } catch(_){ return null; }
}
let playDone = null;                                      // resolves the clip that's playing
let ducked = false;                                       // quieter while we check if you said "Jarvis"
function duck(on){ ducked = on; if (player) player.volume = on ? 0.15 : 1; }
function playUrl(url){
  return new Promise(res => {
    if (player) player.pause();
    player = new Audio(url);
    player.volume = ducked ? 0.15 : 1;
    const done = () => { if (playDone === done) playDone = null; URL.revokeObjectURL(url); res(); };
    playDone = done;
    player.onended = done; player.onerror = done;
    player.play().catch(done);
  });
}
function stopSpeaking(){
  ducked = false;
  if (SQ) SQ.dead = true;
  if (player){ try { player.pause(); } catch(_){} }
  playDone?.();
  if (window.speechSynthesis) speechSynthesis.cancel();
  document.body.classList.remove('speaking');
}

/* ── barge-in: talk over JARVIS and he stops ──
   While he thinks or speaks the mic stays open. Sustained voice above a raised
   threshold (higher while he's speaking, so his own voice through the speakers
   doesn't trigger it) stops the audio, cancels the run and starts your turn. */
let bargeSince = 0, bargeLoud = 0;
function bargeCheck(t){
  analyser.getByteTimeDomainData(vdata);
  let s=0; for (let i=0;i<vdata.length;i++){ const v=(vdata[i]-128)/128; s+=v*v; }
  const rms = Math.sqrt(s/vdata.length);
  const talking = document.body.classList.contains('speaking');
  const thr = talking ? Math.max(threshold * 2.8, 0.05) : Math.max(threshold * 1.6, 0.03);
  if (rms > thr){
    bargeLoud = t;
    if (!bargeSince) bargeSince = t;
    else if (t - bargeSince > (talking ? 280 : 220)) doBarge(rms);   // a bit longer while he talks, so his own echo doesn't trip it
  } else if (bargeSince && t - bargeLoud > 120) bargeSince = 0;      // tolerate tiny gaps between syllables
}
function doBarge(rms){
  bargeSince = 0;
  const talking = document.body.classList.contains('speaking');
  if (!RT.wake || talking || performance.now() < followUntil){
    // talking over him (or no wake word in use): stop right away, and take what
    // you say as your next turn — no "Jarvis" needed to interrupt
    log('voice','VOICE', 'unterbrochen — ich höre zu');
    stopSpeaking();
    curAbort?.abort();
    openFollowup(Math.max(RT.followup, 8));
  } else {
    // he's only thinking: keep going unless what you say contains "Jarvis"
    log('voice','VOICE', 'höre mit — breche nur bei „Jarvis“ ab');
  }
  suppress = false;
  beginTurn({barge:true, rms});
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
function resumeAfterIgnore(){
  duck(false);
  const busy = running || document.body.classList.contains('speaking');
  if (busy){ suppress = true; }                         // back to barge-in watching
  else { suppress = false; if (convo) beginTurn(); }
}
function sqEnqueue(text){
  text = text.trim();
  if (!SQ || !text || muted) return;
  if (SQ.spoken > 900) return;                            // long answers: read the start, rest is on screen
  SQ.spoken += text.length;
  if (!SQ.any){
    SQ.any = true;
    // go deaf before the first word — unless you're mid-sentence (barge-in turn)
    if (recorder && recorder.state === 'recording') duck(true); else suppress = true;
  }
  const audio = ttsUrl(text);                             // start fetching now (prefetch)
  const q = SQ;
  SQ.chain = SQ.chain.then(async () => {
    if (q.dead) return;                                   // conversation was stopped
    document.body.classList.add('speaking');
    const url = await audio;
    if (q.dead){ if (url) URL.revokeObjectURL(url); return; }   // interrupted while it was loading
    if (url) await playUrl(url); else await browserSpeak(text);
  });
}
function sqFeed(delta){
  if (!SQ) return;
  SQ.buf += delta;
  // cut at sentence ends (., !, ?, …, :) followed by a space; keep chunks ≥ 24 chars
  let m;
  while ((m = SQ.buf.match(/^([\s\S]{24,}?[.!?…:])\s+/))){
    sqEnqueue(m[1]); SQ.buf = SQ.buf.slice(m[0].length);
  }
}
function sqFlush(){
  if (!SQ) return Promise.resolve();
  sqEnqueue(SQ.buf); SQ.buf = '';
  return SQ.chain.then(() => document.body.classList.remove('speaking'));
}

// ── start / stop the whole conversation ──
/* ══════════ browser speech recognition (no ElevenLabs key needed) ══════════
   Chrome / Edge recognise speech themselves. Same loop as below: listen → you
   stop → JARVIS answers and speaks → listens again. Deaf while it speaks. */
let srec = null, srBusy = false;
function srStart(){
  if (!convo || suppress || srBusy) return;
  srec = new SR();
  srec.lang = RT.lang; srec.interimResults = true; srec.continuous = false; srec.maxAlternatives = 1;
  let finalText = '';
  srec.onstart = () => setState('listening','LISTENING','sprich jetzt…');
  srec.onresult = e => {
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++){
      const r = e.results[i];
      if (r.isFinal) finalText += r[0].transcript; else interim += r[0].transcript;
    }
    const shown = (finalText + interim).trim();
    if (shown) $('#strun').textContent = '“' + shown.slice(-46) + '”';
  };
  srec.onerror = e => {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed'){
      log('error','VOICE','Mikrofon blockiert — in der Adressleiste erlauben'); stopConvo();
    } else if (e.error === 'network'){
      log('error','VOICE','Spracherkennung braucht Internet (Browser-Dienst) — nicht erreichbar');
    } else if (e.error !== 'no-speech' && e.error !== 'aborted'){
      log('error','VOICE',`Spracherkennung: ${e.error}`);
    }
  };
  srec.onend = async () => {
    srec = null;
    const text = finalText.trim();
    if (!convo) return;
    if (!text){ setTimeout(srStart, 150); return; }     // nothing heard — keep listening
    log('voice','VOICE',`erkannt (Browser): "${text}"`);
    if (!wakeOk(text)){ log('voice','VOICE','ignoriert — kein „Jarvis“ im Satz'); ignoredHint(); setTimeout(srStart, 150); return; }
    srBusy = true; suppress = true;
    const armed = $('#input').dataset.cmd || '';
    const full = (armed ? armed + ' ' : '') + text;
    $('#input').value = ''; disarm();
    log('send','SEND',`auto-sent voice: ${full}`);
    await transmit(full);
    srBusy = false; suppress = false;
    if (convo) setTimeout(srStart, 250);
  };
  try { srec.start(); } catch(_){ setTimeout(srStart, 400); }
}

async function micToggle(){
  if (convo){ stopConvo(); return; }
  if (!RT.stt){
    if (!SR){ log('error','VOICE','Kein ElevenLabs-Key und dieser Browser kann keine Spracherkennung — Chrome oder Edge benutzen.'); return; }
    try {                                                   // ask for the mic once, up front
      const s = await navigator.mediaDevices.getUserMedia({audio:true});
      s.getTracks().forEach(t => t.stop());
    } catch(_){ log('error','VOICE','Mikrofon blockiert — in der Adressleiste erlauben'); return; }
    convo = true; suppress = false;
    openFollowup(15);                         // you just clicked: first sentence needs no "Jarvis"
    $('#mic').classList.add('on'); $('#mic').textContent = '● LIVE';
    log('voice','VOICE',`Gespräch offen · Browser-Spracherkennung (${RT.lang})`);
    srStart();
    return;
  }
  const opts = {echoCancellation:true, noiseSuppression:true, autoGainControl:true};
  try {
    micStream = await navigator.mediaDevices.getUserMedia({audio:opts});
    // The browser's default mic is often not the one you're talking into.
    // Open with ?mic=<part of its name> once; the choice is remembered.
    const want = new URLSearchParams(location.search).get('mic');
    try { if (want !== null) localStorage.setItem('jarvis.mic', want); } catch(_){}
    let pref = want; try { pref = pref ?? localStorage.getItem('jarvis.mic'); } catch(_){}
    const mics = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind==='audioinput');
    const pick = pref && mics.find(d => d.label.toLowerCase().includes(pref.toLowerCase()));
    if (pick){
      micStream.getTracks().forEach(t=>t.stop());
      micStream = await navigator.mediaDevices.getUserMedia({audio:{...opts, deviceId:{exact:pick.deviceId}}});
    } else if (pref){
      log('error','VOICE',`no mic matching "${pref}" — using the default`);
    }
    log('voice','VOICE',`mic in use: ${micStream.getAudioTracks()[0]?.label || 'unknown'}`);
    log('voice','VOICE',`mics available: ${mics.map(d=>d.label).join(' · ')}`);
  } catch(e){ log('error','VOICE','mic blocked — allow it in the address bar'); return; }
  actx = new (window.AudioContext||window.webkitAudioContext)();
  await actx.resume();
  analyser = actx.createAnalyser(); analyser.fftSize = 1024;
  actx.createMediaStreamSource(micStream).connect(analyser);
  vdata = new Uint8Array(analyser.fftSize);
  convo = true; suppress = false;
  openFollowup(15);                           // you just clicked: first sentence needs no "Jarvis"
  $('#mic').classList.add('on'); $('#mic').textContent = '● LIVE';
  log('voice','VOICE','conversation open · listening');
  beginTurn();
}

function stopConvo(){
  convo = false; suppress = false;
  if (SQ) SQ.dead = true;
  if (srec){ try{ srec.abort(); }catch(_){} srec = null; }
  if (window.speechSynthesis) speechSynthesis.cancel();
  if (vad){ clearInterval(vad); vad=null; }
  if (recorder && recorder.state==='recording'){ recorder._cancel=true; try{recorder.stop();}catch(_){} }
  recorder = null;
  if (player){ try{player.pause();}catch(_){} }
  if (micStream){ micStream.getTracks().forEach(t=>t.stop()); micStream=null; }
  if (actx){ actx.close().catch(()=>{}); actx=null; analyser=null; }
  document.body.classList.remove('speaking');
  $('#mic').classList.remove('on'); $('#mic').textContent = '◉ VOICE';
  log('voice','VOICE','conversation closed');
  setState('', 'STANDBY', 'awaiting uplink');
}

// ── one listening turn ──
function beginTurn(opts = {}){
  if (!convo || suppress || !micStream) return;
  if (recorder && recorder.state === 'recording') return;   // a barge-in already opened this turn
  chunks = []; spoke = false; peak = 0;
  floorSum = 0; floorN = 0; calibrating = true;
  if (opts.barge){
    // you're already talking: keep the room's threshold, skip calibration
    spoke = true; calibrating = false; peak = opts.rms || 0;
  } else threshold = 0.02;
  recorder = new MediaRecorder(micStream, pickMime());
  recorder.ondataavailable = e => { if (e.data?.size) chunks.push(e.data); };
  recorder.onstop = ship;
  recorder.start(250);                          // timeslice → data flows reliably
  turnStart = loudAt = performance.now();
  setState('listening','LISTENING','listening…');
  if (!vad) vad = setInterval(vtick, 40);
}

function meter(rms){
  // live input bar in the reactor subtitle, so you can SEE it hearing you
  document.documentElement.style.setProperty('--lvl', Math.min(1, rms * 9).toFixed(3));
  const n = Math.max(0, Math.min(14, Math.round(rms * 90)));
  $('#strun').textContent = 'IN ' + '▮'.repeat(n) + '▯'.repeat(14 - n);
}

function endTurn(reason){
  log('voice','VOICE',`${reason} · peak ${peak.toFixed(3)} · thr ${threshold.toFixed(3)}`);
  try { recorder.stop(); } catch(_){}           // → ship()
}

function pickMime(){
  for (const m of ['audio/webm;codecs=opus','audio/webm','audio/mp4'])
    if (window.MediaRecorder?.isTypeSupported?.(m)) return {mimeType:m};
  return undefined;
}

function vtick(){
  if (!analyser) return;
  const t = performance.now();
  if (convo && suppress && (running || document.body.classList.contains('speaking'))){
    window.JLVL = 0;
    return bargeCheck(t);
  }
  if (suppress || !recorder || recorder.state!=='recording') return;
  analyser.getByteTimeDomainData(vdata);
  let s=0; for (let i=0;i<vdata.length;i++){ const v=(vdata[i]-128)/128; s+=v*v; }
  const rms = Math.sqrt(s/vdata.length);
  window.JLVL = Math.min(1, rms * 9);
  peak = Math.max(peak, rms);
  meter(rms);

  // first 300ms: measure the room's noise floor, set a threshold just above it
  if (calibrating){
    floorSum += rms; floorN++;
    if (t - turnStart > 300){
      const floor = floorSum / Math.max(1, floorN);
      threshold = Math.max(0.012, floor * 2.2 + 0.006);
      calibrating = false;
    }
    return;
  }

  // "quiet" is relative to how loud you actually spoke, so room noise above the
  // floor no longer keeps the turn open until the 18s cap
  const quiet = rms < Math.max(threshold, spoke ? peak * 0.32 : 0);
  if (!quiet){
    loudAt = t;
    if (!spoke){ spoke = true; log('voice','VOICE','speech detected'); }
  } else if (spoke && t - loudAt > SILENCE){
    return endTurn('silence');
  }

  // failsafes so it can never hang: cap the length, re-listen if no speech at all
  if (t - turnStart > MAX_TURN_MS) return endTurn('max-length');
  if (!spoke && t - turnStart > NO_SPEECH_MS) return endTurn('no-speech');
}

async function ship(){
  const cancel = recorder?._cancel;
  const blob = new Blob(chunks, {type: recorder?.mimeType || 'audio/webm'}); chunks=[];
  if (cancel){ return; }
  // no speech heard, too short, or too small — just listen again, don't ship ambient noise
  if (!spoke || blob.size < 1400 || performance.now()-turnStart < MIN_TURN_MS){
    if (convo) resumeAfterIgnore();
    return;
  }
  const wasRunning = running;
  if (!wasRunning) setState('running','TRANSCRIBING','…');
  log('voice','VOICE',`uploading ${Math.round(blob.size/1024)}KB to server STT`);
  const t0 = performance.now();
  try {
    const r = await fetch('/api/listen', {method:'POST',
      headers:{'content-type':blob.type||'audio/webm'}, body:blob}).then(r=>r.json());
    const text = (r.text||'').trim();
    const ms = Math.round(performance.now() - t0);
    if (!text){
      log('voice','VOICE','nothing transcribed');
      if (convo) resumeAfterIgnore(); else setState('','STANDBY','nothing heard');
      return;
    }
    log('voice','VOICE',`transcribed by ElevenLabs in ${ms}ms: "${text}"`);
    if (!wakeOk(text)){
      log('voice','VOICE','ignoriert — kein „Jarvis“ im Satz');
      ignoredHint();
      if (!running && !document.body.classList.contains('speaking')) setState('listening','LISTENING','…');
      if (convo) resumeAfterIgnore();
      return;
    }
    // it's for JARVIS: cut off whatever he's still doing, then send
    const my = ++turnSeq;
    if (running || document.body.classList.contains('speaking')){
      stopSpeaking(); curAbort?.abort();
      while (running) await sleep(30);
    }
    duck(false);
    const armed = $('#input').dataset.cmd || '';
    const full = (armed ? armed + ' ' : '') + text;
    $('#input').value = ''; disarm();
    log('send','SEND',`auto-sent voice: ${full}`);
    suppress = true;                            // not recording now — only barge-in listens
    await transmit(full);                       // runs, then speaks; both with mic deaf
    if (my !== turnSeq) return;                 // a newer turn took over — it owns the mic
    // turn's done — hand the floor back and listen again
    suppress = false;
    if (convo) beginTurn();
  } catch(e){
    log('error','VOICE','transcription failed');
    if (convo) resumeAfterIgnore(); else setState('error','FAULT','transcription failed');
  }
}

// ══════════ command matrix ══════════
function disarm(){
  document.querySelectorAll('.cmd').forEach(c=>c.classList.remove('armed'));
  $('#input').dataset.cmd = '';
}
$('#cmds').addEventListener('click', e => {
  const b = e.target.closest('.cmd'); if (!b) return;
  const cmd = b.dataset.cmd;
  if ($('#input').dataset.cmd === cmd){ disarm(); $('#tip').textContent = defaultTip; return; }
  disarm(); b.classList.add('armed'); $('#input').dataset.cmd = cmd;
  $('#input').focus();
  $('#tip').textContent = TIPS[cmd] || `Armed ${cmd} — now type or speak.`;
  log('command', 'COMMAND', `armed ${cmd}`);
});
const TIPS = {
  '/new':'Fresh thread — clears the conversation and starts Jarvis clean.',
  '/goal':'Say your standing objective, e.g. “grow the newsletter to 5k”.',
  '/profile':'Tell Jarvis about you — it saves it for every future run.',
  '/background':'Say a mission, e.g. “research competitors and save a report”.',
  '/personality':'Set the persona, e.g. “dry, brief, British butler”.',
  '/kanban':'Say a task to queue it, or transmit alone to hear the queue.',
  '/tools':'Transmit alone to hear which tools and connectors are live.',
  '/commands':'Transmit alone for the full command list.'
};
let defaultTip = '';

// ── connected-tools chips (filled from the first run's STATUS event) ──
function setChips(list){
  const box = $('#chips');
  if (!list || !list.length){
    box.innerHTML = '<span class="chip muted">no connectors loaded</span>';
    return;
  }
  box.innerHTML = list.map(n =>
    `<span class="chip on">${esc(String(n).replace(/^claude\.ai /,'').replace(/^plugin:/,''))}</span>`
  ).join('');
}

// ══════════ controls ══════════
function sendFromInput(){
  const armed = $('#input').dataset.cmd || '';
  const raw = $('#input').value.trim();
  if (!raw && !armed) return;
  const full = (armed && !raw.startsWith('/')) ? `${armed} ${raw}` : (raw || armed);
  $('#input').value = ''; disarm(); $('#tip').textContent = defaultTip;
  log('send','SEND',`transmit: ${full}`);
  transmit(full);
}
$('#run').onclick = sendFromInput;
$('#mic').onclick = micToggle;
$('#mute').onclick = () => {
  muted = !muted; const b=$('#mute');
  b.textContent = muted?'🔇':'🔊'; b.classList.toggle('on',!muted); b.classList.toggle('off',muted);
  if (muted && player) player.pause();
};
$('#input').addEventListener('keydown', e => {
  if (e.key==='Enter' && (e.metaKey||e.ctrlKey)){ e.preventDefault(); sendFromInput(); }
});
$('#cmds2').onclick = () => transmit('/commands');
$('#clear').onclick = () => {
  $('#input').value = ''; disarm(); $('#tip').textContent = defaultTip;
  $('#response').innerHTML = '<span class="ph">Standing by. Transmit an instruction.</span>';
  setTag('', 'IDLE'); setState('', 'STANDBY', 'awaiting uplink');
};

// ── mission controls ──
document.querySelector('.mctl').addEventListener('click', e => {
  const b = e.target.closest('.mbtn'); if (!b) return;
  switch (b.dataset.mc){
    case 'status':
      log('status','STATUS', `voice=${RT.tts?'elevenlabs':'off'} · `
        + `session=${$('#sy-session').textContent} · uplink=${now()}`);
      break;
    case 'tools':  transmit('/tools'); break;
    case 'queue':  transmit('/kanban'); break;
    case 'wipe':   $('#log').innerHTML = ''; log('note','LOG','cleared'); break;
  }
});

// ══════════ system panel ══════════
function sys(id, val, cls){
  const el = $('#sy-' + id); if (!el) return;
  el.textContent = val; if (cls != null) el.className = cls;
}
// live clock in the system panel
setInterval(() => sys('clock', now()), 1000);

// poll for finished /background missions and report them when they land
setInterval(async () => {
  try {
    const j = await fetch('/api/jobs').then(r => r.json());
    for (const d of (j.done || [])){
      log('complete','MISSION', `${d.mission} → ${(d.result||'').slice(0,200)}`);
      if (!running) speak(`Mission complete. ${(d.result||'').slice(0,300)}`);
    }
  } catch(_){}
}, 4000);

// ══════════ minimal view: only the orb ══════════
let capTimer = null;
function showCaption(text, isErr){
  const c = $('#mCap'); if (!c) return;
  c.textContent = text || ''; c.classList.toggle('err', !!isErr); c.classList.add('on');
  clearTimeout(capTimer);
  capTimer = setTimeout(() => c.classList.remove('on'), isErr ? 9000 : 12000);
}
function hideHint(){ $('#mHint')?.classList.add('gone'); }
$('#mOrb').onclick = () => { hideHint(); micToggle(); };
function openType(){
  hideHint(); const f = $('#mType'); f.hidden = false; $('#mInput').focus();
}
$('#mType').addEventListener('submit', async e => {
  e.preventDefault();
  const v = $('#mInput').value.trim(); if (!v) return;
  $('#mInput').value = ''; $('#mType').hidden = true;
  log('send','SEND',`transmit: ${v}`);
  await transmit(v);
  if (!convo && answer) showCaption(answer);           // typed → also show the answer
});
document.addEventListener('keydown', e => {
  const typing = e.target.closest?.('input,textarea');
  if (e.key === 'Escape'){
    if (!$('#mType').hidden){ $('#mType').hidden = true; return; }
    if (convo && $('#board').hidden) stopConvo();
    return;
  }
  if (typing || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === 't'){ e.preventDefault(); openType(); }
  else if (k === 'b'){ e.preventDefault(); hideHint(); $('#boardBtn').click(); }
  else if (k === 'h'){
    document.documentElement.classList.toggle('minimal');
    try { localStorage.setItem('jarvis.full', document.documentElement.classList.contains('minimal') ? '0' : '1'); } catch(_){}
  }
  else if (k === ' ' && document.documentElement.classList.contains('minimal')){ e.preventDefault(); hideHint(); micToggle(); }
});
try { if (localStorage.getItem('jarvis.full') === '1') document.documentElement.classList.remove('minimal'); } catch(_){}
setTimeout(hideHint, 9000);

// ══════════ boot ══════════
(async () => {
  defaultTip = $('#tip').textContent;
  try {
    const s = await fetch('/api/status').then(r=>r.json());
    RT.tts = s.tts==='elevenlabs'; RT.stt = s.stt==='elevenlabs';
    if (s.lang) RT.lang = s.lang;
    if (s.wake != null) RT.wake = s.wake;
    if (s.followup != null) RT.followup = s.followup;

    const port = location.port || '80';
    sys('gw', `online · :${port}`, 'ok');
    sys('brain', 'JARVIS Core', 'ok');
    const browserVoice = !RT.stt && !!SR;
    sys('voice', RT.tts ? 'ElevenLabs' : browserVoice ? 'Browser' : 'off', RT.tts || browserVoice ? '' : 'warn');
    sys('profile', 'default');
    sys('session', s.session ? s.session.slice(0,8) : 'none');
    sys('clock', now());

    // header pills
    $('#p-gw').textContent = `Gateway: online ${location.origin}`;
    $('#p-voice').textContent = RT.tts
      ? 'Voice: ElevenLabs STT / ElevenLabs TTS'
      : browserVoice ? `Voice: Browser (${RT.lang})` : 'Voice: unavailable';
    if (!RT.tts && !browserVoice) $('#p-voice').previousElementSibling?.classList.replace('am','bad');

    log('status', 'BOOT',
        `gateway online · core ready · permission=${s.permission}`);
    log('voice', 'VOICE', RT.stt ? 'channel ready — ElevenLabs STT / ElevenLabs TTS'
      : browserVoice ? `channel ready — Browser-Spracherkennung + Browser-Stimme (${RT.lang})`
      : 'kein Mikrofon-Dienst — ElevenLabs-Key setzen oder Chrome/Edge nutzen');
    setState('', 'STANDBY', 'awaiting uplink');
  } catch(e){
    sys('gw','offline','warn');
    $('#p-gw').textContent = 'Gateway: offline';
    $('#p-gw-dot').classList.replace('ok','bad');
    log('error','STATUS','server unreachable');
  }
})();
