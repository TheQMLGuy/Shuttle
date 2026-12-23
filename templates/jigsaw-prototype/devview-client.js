// The screen's side of the dev view. A screen asks the engine for things with devview.call(name, args);
// inside the dev view, every call is also handed to it (with every step of what happened), so it can play
// the action out. devview.action(name, run) names something the walkthrough's "Show me" can do for you.
window.devview = (() => {
  const actions = {};
  const inside = window.parent && window.parent !== window;

  async function call(fn, args = {}) {
    const response = await fetch('/api/call', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fn, args }) });
    const data = await response.json();
    if (inside && fn !== 'films') window.parent.postMessage({ type: 'devview-trace', fn, args, data }, location.origin);
    if (data.error) throw new Error(data.error);
    return data.result;
  }

  function action(name, run) {
    actions[name] = run;
  }

  window.addEventListener('message', (e) => {
    if (e.origin !== location.origin || !e.data || e.data.type !== 'devview-do') return;
    const run = actions[e.data.action];
    if (run) run();
  });

  return { call, action, inside };
})();
