// Claude Code from your own computer, as a chat in the AI pane (its third choice, "Code"). Shuttle draws it
// itself (no web page): each message runs the Claude Code CLI headless in the project's folder, where it
// can read and change your notes and experiments and run them (src-tauri/src/chat.rs). The reply streams
// in as it is written; the next message carries on the same Claude Code session. Each thread has its own
// chat, like its claude.ai chat; "New chat" deletes the conversation and starts afresh.
import { h, icon, clear, toast } from './ui.js';
import { app, api } from './app.js';

// A little Markdown: code blocks, inline code, bold, links as text, paragraphs. Everything is escaped first.
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
function md(text) {
  const parts = String(text || '').split(/```[\w+-]*\n?/);
  return parts
    .map((p, i) => {
      if (i % 2) return `<pre class="cc-pre"><code>${esc(p.replace(/\n$/, ''))}</code></pre>`;
      return esc(p)
        .split(/\n{2,}/)
        .filter((x) => x.trim())
        .map((para) => `<p>${para.replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>').replace(/\n/g, '<br>')}</p>`)
        .join('');
    })
    .join('');
}
const shortPath = (p) => String(p || '').replace(/\\/g, '/').replace(/^.*\/projects\/[^/]+\//, '');

export function createCodeChat() {
  let slug = null;
  let key = null;
  let running = false;
  let live = null; // the reply being written: { box, text }
  let cost = 0;

  const log = h('div.cc-log');
  const input = h('textarea.cc-input', { rows: 3, placeholder: 'Ask Claude Code… it works in this project’s folder (Enter to send, Shift+Enter for a new line)' });
  const sendBtn = h('button.btn.primary.small', { type: 'button', onclick: () => (running ? stop() : send()) });
  const foot = h('span.cc-foot.muted');
  const el = h('div.code-chat', log, h('div.cc-compose', input, h('div.cc-actions', foot, h('span.grow'), sendBtn)));

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  });
  const setRunning = (on) => {
    running = on;
    clear(sendBtn).append(on ? icon('stop', 13) : icon('play', 13), on ? 'Stop' : 'Send');
    sendBtn.classList.toggle('danger', on);
    el.classList.toggle('busy', on);
  };
  setRunning(false);

  const atBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  const toBottom = (force) => {
    if (force || atBottom()) log.scrollTop = log.scrollHeight;
  };

  function empty() {
    return h(
      'div.cc-empty',
      icon('code', 26),
      h('h3', 'Claude Code, on your computer'),
      h('p', 'It works in this project’s folder: it can read and change your notes and experiments, write new ones and run them. Ask it for an experiment and it appears on the Experiments page.'),
      h('p.muted', 'It uses the Claude Code you are logged in to in a terminal (', h('code', 'claude'), ' then ', h('code', '/login'), ').')
    );
  }
  function userMsg(m) {
    return h('div.cc-msg.cc-user', h('div.cc-bubble', m.text));
  }
  function toolLine(t) {
    return h('div.cc-tool', icon(t.name === 'Bash' ? 'play' : /Edit|Write/.test(t.name) ? 'pen' : 'search', 11), h('b', t.name), ' ', h('span', shortPath(t.text).slice(0, 160)));
  }
  function aiMsg(m) {
    const box = h('div.cc-msg.cc-ai');
    (m.tools || []).forEach((t) => box.append(toolLine(t)));
    if (m.text) box.append(h('div.cc-text', { innerHTML: md(m.text) }));
    if (m.error) box.append(h('div.cc-error', m.error));
    return box;
  }

  async function load() {
    clear(log);
    live = null;
    if (!slug || !key) return;
    let c;
    try {
      c = await api.chat.read(slug, key);
    } catch (e) {
      log.append(h('div.cc-error', e.message));
      return;
    }
    cost = (c.messages || []).reduce((s, m) => s + (m.cost || 0), 0);
    if (!c.messages.length && !c.running) log.append(empty());
    for (const m of c.messages) log.append(m.role === 'user' ? userMsg(m) : aiMsg(m));
    setRunning(!!c.running);
    if (c.running) startLive();
    showFoot();
    toBottom(true);
  }
  const showFoot = () => (foot.textContent = cost ? `$${cost.toFixed(2)} this chat` : '');

  function startLive() {
    if (live) return;
    const text = h('div.cc-text.cc-streaming');
    const box = h('div.cc-msg.cc-ai', h('div.cc-thinking', h('span.spinner'), 'Claude Code is working…'), text);
    live = { box, text, buf: '', done: '' };
    log.querySelector('.cc-empty')?.remove();
    log.append(box);
    toBottom(true);
  }

  // what you are looking at goes with the message, and the open page is saved first so Claude reads it
  async function send() {
    const text = input.value.trim();
    if (!text || running || !slug) return;
    try {
      if (app.thread) await app.thread.flush();
      if (app.experiment) await app.experiment.flush();
    } catch {}
    const r = app.route || {};
    const title = r.view === 'experiment' ? document.querySelector('.page-title')?.textContent?.trim() || '' : r.view === 'thread' ? document.querySelector('.page-title')?.textContent?.trim() || '' : '';
    log.querySelector('.cc-empty')?.remove();
    log.append(userMsg({ text }));
    input.value = '';
    setRunning(true);
    startLive();
    try {
      await api.chat.send(slug, key, text, { view: r.view || '', id: r.id || '', title });
    } catch (e) {
      setRunning(false);
      live?.box.remove();
      live = null;
      log.append(h('div.cc-error', e.message));
      input.value = text;
    }
  }
  function stop() {
    if (slug && key) api.chat.stop(slug, key).catch(() => {});
  }

  api.on.chatEvent((e) => {
    if (e.slug !== slug || e.key !== key) return;
    if (e.kind === 'start') return startLive();
    if (!live && e.kind !== 'done') startLive();
    if (e.kind === 'delta') {
      live.buf += e.text;
      live.text.innerHTML = md(live.done + live.buf);
      return toBottom();
    }
    if (e.kind === 'text') {
      // a finished block of text: it replaces what was streamed of it
      live.done += (live.done ? '\n\n' : '') + e.text;
      live.buf = '';
      live.text.innerHTML = md(live.done);
      return toBottom();
    }
    if (e.kind === 'tool') {
      live.box.insertBefore(toolLine(e), live.text);
      live.box.querySelector('.cc-thinking')?.replaceChildren(h('span.spinner'), `${e.name}…`);
      return toBottom();
    }
    if (e.kind === 'info') {
      live.box.insertBefore(h('div.cc-tool.muted', e.text), live.text);
      return;
    }
    if (e.kind === 'done') {
      setRunning(false);
      if (live) {
        live.box.querySelector('.cc-thinking')?.remove();
        live.text.classList.remove('cc-streaming');
        if (e.text) live.text.innerHTML = md(e.text);
        if (e.error) live.box.append(h('div.cc-error', e.error));
      }
      live = null;
      cost += e.cost || 0;
      showFoot();
      toBottom();
      afterChanges(e.changed || []);
    }
  });

  // Claude changed files: the open experiment shows its new code at once (Ctrl+Z brings the old back);
  // a changed note is offered for reloading; a new experiment shows in the sidebar.
  async function afterChanges(paths) {
    if (!paths.length) return;
    const norm = paths.map((p) => p.replace(/\\/g, '/'));
    await app.loadProjects().catch(() => {});
    const r = app.route || {};
    if (r.view === 'experiment' && app.experiment && norm.some((p) => p.endsWith(`/experiments/${r.id}/main.py`))) {
      try {
        const x = await api.experiments.read(r.slug, r.id);
        if (x.code !== undefined) app.experiment.setCode(x.code);
        toast('Claude Code changed this experiment’s code. Ctrl+Z brings the old code back.', { kind: 'ok', ms: 5000 });
      } catch {}
    } else if (r.view === 'thread' && norm.some((p) => p.endsWith(`/threads/${r.id}.md`))) {
      toast('Claude Code changed this note.', { kind: 'info', ms: 9000, action: { label: 'Show it', run: () => app.go({ ...r }) } });
    } else if (r.view === 'experiments') {
      app.go({ ...r });
    }
    app.emit('projects');
  }

  return {
    el,
    // the chat of a project's thread (or of the project, outside a thread)
    use(s, k) {
      if (s === slug && k === key) return;
      slug = s;
      key = k;
      setRunning(false);
      load();
    },
    async reset() {
      if (!slug || !key) return;
      try {
        await api.chat.clear(slug, key);
      } catch (e) {
        return toast(e.message, { kind: 'error' });
      }
      cost = 0;
      load();
      input.focus();
    },
    // "Ask AI" from a selection: the quote goes into the message box, for you to add your question
    insert(text) {
      input.value = (input.value ? input.value.replace(/\s*$/, '\n\n') : '') + text;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      return true;
    },
    focus: () => input.focus(),
  };
}
