// The page's only door to Shuttle's Rust side (Tauri). It keeps the shape the views were written
// against (window.spool.threads.save(...), window.spool.on.capture(fn) ...), so they never see Tauri.
const T = window.__TAURI__;

async function invoke(cmd, args) {
  try {
    return await T.core.invoke(cmd, args);
  } catch (e) {
    throw new Error(typeof e === 'string' ? e : (e && e.message) || String(e));
  }
}
const call = (name) => (...args) => invoke('spool_call', { name, args });
const on = (event) => (fn) => {
  let off = null;
  let gone = false;
  T.event.listen(event, (e) => fn(e.payload)).then((u) => (gone ? u() : (off = u)));
  return () => {
    gone = true;
    off && off();
  };
};

window.spool = {
  settings: { get: call('settings:get'), set: call('settings:set') },
  state: { get: call('state:get'), ui: call('state:ui') },
  projects: { list: call('projects:list'), create: call('projects:create'), update: call('projects:update'), setCodebase: call('projects:setCodebase'), setLocal: call('projects:setLocal'), delete: call('projects:delete') },
  threads: {
    list: call('threads:list'),
    read: call('threads:read'),
    create: call('threads:create'),
    save: call('threads:save'),
    delete: call('threads:delete'),
    addSource: call('threads:addSource'),
    setLocal: call('threads:setLocal'),
  },
  features: { list: call('features:list'), add: call('features:add'), update: call('features:update'), delete: call('features:delete'), addNote: call('features:addNote'), deleteNote: call('features:deleteNote') },
  versions: { list: call('versions:list') },
  experiments: {
    list: call('experiments:list'),
    read: call('experiments:read'),
    create: call('experiments:create'),
    save: call('experiments:save'),
    delete: call('experiments:delete'),
    run: call('experiments:run'),
    stop: call('experiments:stop'),
    running: call('experiments:running'),
    python: call('experiments:python'),
  },
  codebase: { info: call('codebase:info'), pick: call('codebase:pick'), init: call('codebase:init'), github: call('codebase:github'), vscode: call('codebase:vscode') },
  jobs: { list: call('jobs:list'), log: call('jobs:log'), cancel: call('jobs:cancel'), plan: call('jobs:plan'), build: call('jobs:build'), v0: call('jobs:v0') },
  // Claude Code as a chat (the AI pane's "Code"), and Shift+Enter on a comment in a code editor
  chat: { read: call('chat:read'), send: call('chat:send'), stop: call('chat:stop'), clear: call('chat:clear') },
  code: { complete: call('code:complete'), cancel: call('code:cancel') },
  // your own understanding of a version, in your words
  understanding: { read: call('understanding:read'), save: call('understanding:save'), delete: call('understanding:delete') },
  description: { read: call('description:read'), save: call('description:save'), delete: call('description:delete') },
  // the workbench: the codebase's files, written by you comment by comment
  files: { list: call('files:list'), read: call('files:read'), write: call('files:write'), delete: call('files:delete') },
  publish: { status: call('publish:status'), run: call('publish:run') },
  shell: { open: call('shell:open') },
  clipboard: { read: call('clipboard:read'), write: call('clipboard:write') },
  data: {
    tables: call('data:tables'),
    rows: call('data:rows'),
    rowPlace: call('data:rowPlace'),
    search: call('data:search'),
    query: call('data:query'),
    pickCsv: call('data:pickCsv'),
    import: call('data:import'),
    drop: call('data:drop'),
  },
  downloads: { list: call('downloads:list'), find: call('downloads:find') },
  refs: { load: call('refs:load'), find: call('refs:find'), dismiss: call('refs:dismiss'), prune: call('refs:prune'), explore: call('refs:explore'), store: call('refs:store'), keep: call('refs:keep'), remove: call('refs:remove') },
  win: { minimize: call('window:minimize'), toggleMaximize: call('window:toggleMaximize'), isMaximized: call('window:isMaximized'), close: call('window:close') },
  app: { quit: call('app:quit'), info: call('app:info'), idle: call('app:idle') },
  notionApp: { status: call('notionapp:status') },
  on: {
    capture: on('capture'),
    cmd: on('cmd'),
    webOpen: on('web:open'),
    download: on('download'),
    jobUpdate: on('jobs:update'),
    jobLog: on('jobs:log'),
    flush: on('app:flush'),
    maximized: on('window:maximized'),
    expOutput: on('exp:output'),
    expDone: on('exp:done'),
    chatEvent: on('chat:event'),
    expClip: on('exp:clip'), // Python with a python tag, copied while Shuttle is in front (tag stripped)
  },
};

// The Claude pane and the web pane are native webviews laid over placeholders in this page.
export const native = {
  pane: (op, label, args = null) => invoke('pane', { op, label, args }),
  onPane: on('pane:state'),
  // A local film, playable through Tauri's asset protocol (only the films and site media folders are allowed).
  fileSrc: (p) => T.core.convertFileSrc(String(p)),
};
