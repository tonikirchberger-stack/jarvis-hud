/* Mission Board — a saved task board you can hand to JARVIS.

   Source of truth is the server (state.json, written atomically), so tasks
   survive restarts. "Send to JARVIS" runs the task through the same Claude
   Code session as the uplink; the server saves the reply onto the card even
   if this tab is closed while it runs. Open tasks are also injected into every
   run, so JARVIS always knows what's on your board. */
(() => {
  const B = { tasks: [], open: new Set(), busy: null, drag: null };
  const board = $('#board');
  const COLS = ['todo', 'doing', 'done'];

  // ── server ──
  async function api(body){
    setSave('saving');
    try {
      const r = await fetch('/api/tasks', {
        method: 'POST', headers: {'content-type': 'application/json'},
        body: JSON.stringify(body)});
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || r.status);
      B.tasks = j.tasks; setSave('ok'); render();
      return j.task;
    } catch (e){
      setSave('err', String(e.message || e));
      return null;
    }
  }
  async function refresh(){
    try {
      const j = await fetch('/api/tasks').then(r => r.json());
      const sig = JSON.stringify(j.tasks);
      if (sig !== B.sig){ B.sig = sig; B.tasks = j.tasks; render(); }
    } catch(_){ setSave('err', 'server unreachable'); }
  }
  function setSave(state, why){
    const el = $('#bsave');
    el.className = 'bsave ' + state;
    el.textContent = state === 'saving' ? '◌ saving…'
                   : state === 'err' ? `⚠ not saved — ${why || 'error'}` : '● saved';
  }

  // ── render ──
  const ago = ts => {
    const s = Math.max(0, Date.now()/1000 - ts);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s/60)}m ago`;
    if (s < 86400) return `${Math.floor(s/3600)}h ago`;
    return new Date(ts*1000).toLocaleDateString('en-GB', {day:'numeric', month:'short'});
  };

  function card(t){
    const open = B.open.has(t.id), busy = B.busy === t.id;
    const last = [...t.log].reverse().find(l => l.who !== 'you');
    const thread = t.log.map(l => `
      <div class="bmsg w-${l.who}">
        <b>${l.who === 'you' ? 'You' : l.who === 'jarvis' ? 'JARVIS' : 'Error'}</b>
        <span>${esc(l.text)}</span><i>${ago(l.at)}</i>
      </div>`).join('');
    return `
    <article class="bcard ${open?'open':''} ${busy?'busy':''} s-${t.status}" draggable="true" data-id="${t.id}">
      <div class="bc-top">
        <button class="bchk" data-act="toggle" title="${t.status==='done'?'Reopen':'Mark done'}">${t.status==='done'?'✓':''}</button>
        <div class="bc-title" data-act="expand">${esc(t.text)}</div>
        ${t.log.length ? `<span class="bc-n" title="messages">${t.log.length}</span>` : ''}
      </div>
      ${!open && last ? `<div class="bc-last">${esc(last.text.slice(0,140))}${last.text.length>140?'…':''}</div>` : ''}
      ${open ? `
      <div class="bc-body">
        <label>Title</label>
        <input class="bc-edit" data-field="text" value="${esc(t.text).replace(/"/g,'&quot;')}" maxlength="300">
        <label>Notes</label>
        <textarea class="bc-edit" data-field="notes" rows="3" placeholder="Context, links, constraints — JARVIS sees these.">${esc(t.notes)}</textarea>
        ${t.log.length ? `<label>Thread</label><div class="bthread">${thread}</div>` : ''}
        <div class="bc-follow">
          <input class="bc-ask" placeholder="${t.log.length ? 'Follow up on this task…' : 'Optional: extra instruction…'}">
        </div>
        <div class="bc-acts">
          <button class="btn primary sm" data-act="send" ${busy?'disabled':''}>${busy ? 'JARVIS is on it…' : 'Send to JARVIS ▸'}</button>
          <button class="btn sm danger" data-act="del">Delete</button>
        </div>
      </div>` : ''}
      <div class="bc-meta">${busy ? '<span class="pulse">● running</span>' : ago(t.at)}</div>
    </article>`;
  }

  function render(){
    // don't clobber what the user is typing in an open card
    const focus = document.activeElement;
    const editing = focus && board.contains(focus) && focus.closest('.bcard')
      ? {id: focus.closest('.bcard').dataset.id, cls: focus.className, field: focus.dataset.field,
         val: focus.value, pos: focus.selectionStart} : null;

    for (const s of COLS){
      const col = board.querySelector(`.bcol[data-status="${s}"]`);
      const list = B.tasks.filter(t => t.status === s);
      col.querySelector('em').textContent = list.length;
      col.querySelector('.blist').innerHTML = list.length ? list.map(card).join('')
        : `<div class="bempty">${s==='todo' ? 'Nothing queued. Add a task above.' : s==='doing' ? 'Drag a card here, or send one to JARVIS.' : 'Finished work lands here.'}</div>`;
    }
    const openN = B.tasks.filter(t => t.status !== 'done').length;
    $('#boardCount').textContent = openN;
    $('#boardCount').classList.toggle('zero', !openN);

    if (editing){
      const c = board.querySelector(`.bcard[data-id="${editing.id}"]`);
      const el = c && (editing.field ? c.querySelector(`[data-field="${editing.field}"]`)
                                     : c.querySelector('.bc-ask'));
      if (el){ el.value = editing.val; el.focus(); try{ el.setSelectionRange(editing.pos, editing.pos); }catch(_){} }
    }
  }

  // ── talking to JARVIS about a task ──
  async function send(id){
    const t = B.tasks.find(x => x.id === id); if (!t) return;
    if (running){ log('note','BOARD','JARVIS is busy — try again when the current run finishes.'); return; }
    const c = board.querySelector(`.bcard[data-id="${id}"]`);
    const extra = c?.querySelector('.bc-ask')?.value.trim() || '';
    const first = !t.log.some(l => l.who === 'jarvis');
    const msg = first
      ? `Task from my board: "${t.text}".`
        + (t.notes ? `\nNotes: ${t.notes}` : '')
        + (extra ? `\nInstruction: ${extra}` : '')
        + `\nWork on it now if you can. Report the outcome in one or two sentences, and say plainly if anything is left or needs my go-ahead.`
      : `About my board task "${t.text}": ${extra || 'Carry on with it and tell me where it stands.'}`;
    const shown = extra || (first ? `▸ ${t.text}` : 'Carry on.');
    if (t.status === 'todo') await api({op:'move', id, status:'doing'});
    B.busy = id; render();
    log('send','BOARD',`task → JARVIS: ${t.text.slice(0,60)}`);
    const ok = await transmit(msg, {taskId: id, shown});
    if (!ok){ B.busy = null; render(); }
  }
  window.onRunFinished = async (taskId) => {
    if (taskId && B.busy === taskId) B.busy = null;
    await refresh(); render();
  };

  // ── events ──
  $('#boardBtn').onclick = () => toggle(true);
  $('#bclose').onclick = () => toggle(false);
  board.addEventListener('mousedown', e => { if (e.target === board) toggle(false); });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !board.hidden) toggle(false);
  });
  function toggle(on){
    board.hidden = !on;
    if (on){ refresh(); setTimeout(() => $('#bnew').focus(), 30); }
  }

  $('#badd').addEventListener('submit', async e => {
    e.preventDefault();
    const v = $('#bnew').value.trim(); if (!v) return;
    $('#bnew').value = '';
    const t = await api({op:'add', text:v});
    if (t) log('command','BOARD',`task added: ${v.slice(0,60)}`);
    else $('#bnew').value = v;                       // don't lose it if the save failed
  });

  board.addEventListener('click', async e => {
    const a = e.target.closest('[data-act]'); if (!a) return;
    const id = a.closest('.bcard')?.dataset.id; if (!id) return;
    const t = B.tasks.find(x => x.id === id);
    switch (a.dataset.act){
      case 'expand': B.open.has(id) ? B.open.delete(id) : B.open.add(id); render(); break;
      case 'toggle': await api({op:'move', id, status: t.status === 'done' ? 'todo' : 'done'}); break;
      case 'send':   send(id); break;
      case 'del':
        if (confirm(`Delete “${t.text}”? This can't be undone.`)){
          B.open.delete(id); await api({op:'delete', id});
        }
        break;
    }
  });

  // title / notes save as you type (debounced) and on blur
  const timers = {};
  function saveField(el){
    const id = el.closest('.bcard').dataset.id, f = el.dataset.field;
    clearTimeout(timers[id+f]);
    const t = B.tasks.find(x => x.id === id);
    if (!t || t[f] === el.value || (f === 'text' && !el.value.trim())) return;
    t[f] = el.value;                                  // optimistic
    api({op:'update', id, [f]: el.value});
  }
  board.addEventListener('input', e => {
    const el = e.target; if (!el.dataset.field) return;
    setSave('saving');
    const k = el.closest('.bcard').dataset.id + el.dataset.field;
    clearTimeout(timers[k]); timers[k] = setTimeout(() => saveField(el), 700);
  });
  board.addEventListener('focusout', e => { if (e.target.dataset.field) saveField(e.target); });
  board.addEventListener('keydown', e => {
    if (e.target.classList.contains('bc-ask') && e.key === 'Enter'){
      e.preventDefault(); send(e.target.closest('.bcard').dataset.id);
    }
  });

  // drag between columns
  board.addEventListener('dragstart', e => {
    const c = e.target.closest?.('.bcard'); if (!c || e.target.closest('input,textarea')) return;
    B.drag = c.dataset.id; c.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', B.drag);
  });
  board.addEventListener('dragend', () => {
    B.drag = null;
    board.querySelectorAll('.dragging,.over').forEach(x => x.classList.remove('dragging','over'));
  });
  board.addEventListener('dragover', e => {
    const col = e.target.closest('.bcol'); if (!col || !B.drag) return;
    e.preventDefault();
    board.querySelectorAll('.bcol.over').forEach(x => x !== col && x.classList.remove('over'));
    col.classList.add('over');
  });
  board.addEventListener('drop', async e => {
    const col = e.target.closest('.bcol'); if (!col || !B.drag) return;
    e.preventDefault();
    const before = e.target.closest('.bcard')?.dataset.id;
    const id = B.drag; B.drag = null;
    await api({op:'move', id, status: col.dataset.status, before: before !== id ? before : undefined});
  });

  // keep in sync with replies saved server-side and /kanban voice adds
  setInterval(refresh, 4000);
  refresh();
})();
