"""devview: see what a prototype does and understand the code behind it at once, as a cast of characters.

Every class is a stick figure: the colour of its clothes says which class, the number on its shirt says
which object (all films wear blue; film #3 has a 3 on its shirt). Every function is a jigsaw piece, held
in the hands of the figure it belongs to. When one figure asks another for something, you see it handed
over, and the pieces lock together where the result of one fits what the next one needs: a piece's left
sockets are what it needs, its right tab is what it gives back, and the shape of a knob is the kind of
data (round = a list, square = a table of named values, triangle = a set, hexagon = a number, arch = text,
keyhole = one of the app's own objects).

A prototype is three files: the engine (plain Python: the behaviour being designed), the screen (one HTML
page in the jigsaw design, which asks the engine for things through devview.call), and a short entry file
that says who the cast is, tells the story in chapters, and starts the dev view:

    from devview import expose, cast, about, chapter, step, serve
    import picks_engine as engine

    expose(engine.recommend)                      # the screen may ask for this
    cast(engine.Matchmaker, "#E0813C", "puts friends and films together")
    about(engine.Taste.closeness, "…what it does, with an example and an analogy…")
    chapter("Press Recommend: the whole chain",
            step("…", "…", target=engine.Taste, show="recommend"))
    serve("picks_app.html", modules=["picks_engine"], title="Friend's picks")

Then `python picks.py` opens the dev view in the browser (the screen alone is at /app). Nothing here
changes what the engine does; it only watches.
"""
import ast
import inspect
import json
import linecache
import os
import sys
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
STEP_LIMIT = 6000
PALETTE = ["#E0813C", "#3E9E7A", "#3B72C0", "#8A63C9", "#C53030", "#D4A843", "#2E7D32", "#5B7FB8", "#B0602A"]
MODULE_COLOUR = "#6A6377"

_exposed = {}    # name -> a function the screen may call
_abouts = {}     # "figure:Class" / "piece:Class.method" / "joint:A>B" / "app:name" / "data:NAME" -> text
_cast = {}       # class name -> {"colour", "role"}
_chapters = []   # [{"title", "steps": [...]}]


# ---------- what a prototype calls ----------

def expose(fn, name=None):
    """Let the screen ask for this function: devview.call("<name>", {...}) on the page."""
    _exposed[name or fn.__name__] = fn
    return fn


def cast(cls, colour=None, role=""):
    """A class's figure: the colour of its clothes, and its role in a few words."""
    _cast[cls.__name__] = {"colour": colour, "role": role}


def about(target, text):
    """The explanation of something: what it is for in the whole, with an example and an analogy.
    target: a class (its figure), a function or method (its piece), a pair (a, b) (how a's result fits b),
    "app:<name>" (a part of the screen, data-piece="<name>"), or "data:<NAME>" (a value in the engine)."""
    _abouts[_key(target)] = text


def step(title, text, target=None, show=None):
    """One step of a chapter. target: what it points at (as for about, or "pane:stage", "pane:code",
    "pane:cast", "pane:screen", "figure:Film#3"); show: the name of a screen action that does it for you
    (the page registers it with devview.action)."""
    return {"title": title, "text": text, "target": _key(target) if target is not None else None, "show": show}


def chapter(title, *steps):
    """A chapter of the walkthrough: a part of the big picture, told in steps."""
    _chapters.append({"title": title, "steps": list(steps)})


def _qual(fn):
    fn = getattr(fn, "__func__", fn)
    return getattr(fn, "__qualname__", getattr(fn, "__name__", str(fn)))


def _key(target):
    if isinstance(target, str):
        return target if ":" in target else f"app:{target}"
    if isinstance(target, tuple) and len(target) == 2:
        return f"joint:{_qual(target[0])}>{_qual(target[1])}"
    if inspect.isclass(target):
        return f"figure:{target.__name__}"
    if callable(target):
        return f"piece:{_qual(target)}"
    return str(target)


# ---------- reading the code ----------

def _norm(path):
    return os.path.normcase(os.path.abspath(path))


def _short(value, limit=80):
    try:
        text = repr(value)
    except Exception:
        text = f"<{type(value).__name__}>"
    return text if len(text) <= limit else text[: limit - 1] + "…"


def ann_kind(text):
    """The kind of data a type hint names (it decides the shape of a knob)."""
    t = (text or "").replace("typing.", "").strip()
    low = t.lower()
    if not t:
        return "any"
    for prefix, kind in (("list", "list"), ("tuple", "list"), ("sequence", "list"), ("iterable", "list"),
                         ("dict", "dict"), ("mapping", "dict"), ("set", "set"), ("frozenset", "set")):
        if low.startswith(prefix):
            return kind
    if low in ("int", "float", "complex"):
        return "number"
    if low == "str":
        return "text"
    if low == "bool":
        return "bool"
    if low == "none":
        return "none"
    return "object"


def value_kind(v):
    if isinstance(v, bool):
        return "bool"
    if isinstance(v, (int, float)):
        return "number"
    if isinstance(v, str):
        return "text"
    if isinstance(v, dict):
        return "dict"
    if isinstance(v, (set, frozenset)):
        return "set"
    if isinstance(v, (list, tuple)):
        return "list"
    if v is None:
        return "none"
    return "object"


def _own_nodes(node):
    stack = list(ast.iter_child_nodes(node))
    while stack:
        n = stack.pop()
        yield n
        if not isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            stack.extend(ast.iter_child_nodes(n))


class Index:
    """Everything in the engine's files, read from the code: modules, classes, functions, data."""

    def __init__(self, modules):
        self.modules = [sys.modules[m] for m in modules if m in sys.modules]
        self.files = {_norm(m.__file__): m for m in self.modules if getattr(m, "__file__", None)}
        self.pieces, self.classes, self.module_info, self.data, self.sources = {}, {}, [], [], {}
        self._spans = []  # (file, start, end, qual)
        for f, mod in self.files.items():
            text = open(f, encoding="utf-8").read()
            self.sources[os.path.basename(f)] = text.splitlines()
            tree = ast.parse(text, f)
            functions = []
            for top in tree.body:
                if isinstance(top, ast.ClassDef):
                    methods = []
                    for part in top.body:
                        if isinstance(part, (ast.FunctionDef, ast.AsyncFunctionDef)):
                            methods.append(self._piece(part, f, mod, top.name))
                    attrs = []
                    for m in top.body:
                        if isinstance(m, ast.FunctionDef):
                            for n in _own_nodes(m):
                                if isinstance(n, ast.Assign):
                                    for t in n.targets:
                                        if isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and t.value.id == "self" and t.attr not in attrs:
                                            attrs.append(t.attr)
                    self.classes[top.name] = {"name": top.name, "module": mod.__name__, "file": os.path.basename(f), "start": top.lineno,
                                              "end": top.end_lineno, "doc": ast.get_docstring(top) or "", "methods": methods, "attributes": attrs}
                elif isinstance(top, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    functions.append(self._piece(top, f, mod, None))
                elif isinstance(top, (ast.Assign, ast.AnnAssign)):
                    targets = top.targets if isinstance(top, ast.Assign) else [top.target]
                    for t in targets:
                        if isinstance(t, ast.Name) and t.id in vars(mod):
                            v = vars(mod)[t.id]
                            self.data.append({"name": t.id, "module": mod.__name__, "kind": value_kind(v), "preview": _short(v, 120),
                                              "file": os.path.basename(f), "start": top.lineno, "end": top.end_lineno, "value": v})
            self.module_info.append({"name": mod.__name__, "file": os.path.basename(f), "doc": ast.get_docstring(tree) or "", "functions": functions})
        # who calls whom, by name (self.x → the same class's method; x → a function of the same module)
        for p in self.pieces.values():
            for name in p.pop("_calls"):
                target = None
                if name.startswith("self.") and p["holder"]:
                    target = f"{p['holder']}.{name[5:]}"
                elif "." not in name:
                    target = name if name in self.pieces else (name + ".__init__" if name + ".__init__" in self.pieces else None)
                elif name.split(".")[-1] in self.pieces:
                    target = name.split(".")[-1]
                if target is None or target == p["qual"]:
                    # some_object.method(): the one method of that name, if only one class has it
                    last = name.split(".")[-1]
                    same = [q for q, x in self.pieces.items() if x["name"] == last and q != p["qual"]]
                    target = same[0] if len(same) == 1 else target
                if target and target in self.pieces and target != p["qual"] and target not in p["calls"]:
                    p["calls"].append(target)
                    self.pieces[target]["called_by"].append(p["qual"])

    def _piece(self, node, f, mod, holder):
        qual = f"{holder}.{node.name}" if holder else node.name
        a = node.args
        params = []
        for x in a.posonlyargs + a.args + a.kwonlyargs:
            if x.arg == "self":
                continue
            ann = ast.unparse(x.annotation) if x.annotation is not None else ""
            params.append({"name": x.arg, "annotation": ann, "kind": ann_kind(ann)})
        returns = ast.unparse(node.returns) if node.returns is not None else ""
        calls = []
        for n in _own_nodes(node):
            if isinstance(n, ast.Call):
                try:
                    text = ast.unparse(n.func)
                except Exception:
                    continue
                if text not in calls:
                    calls.append(text)
        self.pieces[qual] = {"qual": qual, "name": node.name, "holder": holder, "module": mod.__name__, "doc": ast.get_docstring(node) or "",
                             "params": params, "returns": returns, "returnsKind": ann_kind(returns) if returns else ("none" if node.name == "__init__" else "any"),
                             "file": os.path.basename(f), "start": node.lineno, "end": node.end_lineno, "calls": [], "called_by": [], "_calls": calls}
        self._spans.append((f, node.lineno, node.end_lineno, qual))
        return qual

    def qual_at(self, file, line):
        f = _norm(file)
        best = None
        for sf, start, end, qual in self._spans:
            if sf == f and start <= line <= end and (best is None or start > best[0]):
                best = (start, qual)
        return best[1] if best else None


class Objects:
    """Numbers the app's own objects per class, in the order they are first seen: Film#1, Film#2, …"""

    def __init__(self, index):
        self.index = index
        self.numbers, self.counts, self.keep, self.own, self.by_key = {}, {}, [], {}, {}

    def label(self, key):
        """A figure's own name, if it has one (a film's title), shown under its feet."""
        obj = self.by_key.get(key)
        for attr in ("title", "name", "label"):
            value = getattr(obj, attr, None)
            if isinstance(value, str) and value:
                return value
        return ""

    def is_own(self, obj):
        t = type(obj)
        if t not in self.own:
            try:
                self.own[t] = t.__name__ in self.index.classes and _norm(inspect.getsourcefile(t) or "") in self.index.files
            except TypeError:
                self.own[t] = False
        return self.own[t]

    def number(self, obj, create=True):
        if not self.is_own(obj):
            return None
        key = id(obj)
        if key not in self.numbers:
            if not create:
                return None
            name = type(obj).__name__
            self.counts[name] = self.counts.get(name, 0) + 1
            self.numbers[key] = f"{name}#{self.counts[name]}"
            self.by_key[self.numbers[key]] = obj
            self.keep.append(obj)  # kept alive, so its id is never reused by another object
        return self.numbers[key]

    def figures_in(self, value):
        """The figures a value is, or holds (a list of films: those films)."""
        one = self.number(value)
        if one:
            return [one]
        items = value.values() if isinstance(value, dict) else value if isinstance(value, (list, tuple, set, frozenset)) else []
        out = []
        for v in list(items)[:60]:
            if isinstance(v, tuple):
                out += [k for k in (self.number(x) for x in v) if k]
            else:
                k = self.number(v)
                if k:
                    out.append(k)
        return out

    def show(self, value, limit=90):
        """A value as a person reads it: the app's objects by their figure (Film #2 (Interstellar)), numbers
        rounded, long things cut short."""
        key = self.number(value)
        if key:
            label = self.label(key)
            return key.replace("#", " #") + (f" ({label})" if label else "")
        if isinstance(value, float):
            return f"{value:.3f}".rstrip("0").rstrip(".") if value == value else "nan"
        if isinstance(value, (list, tuple)) and value and any(self.is_own(v) or isinstance(v, (float, tuple)) for v in value):
            inner = ", ".join(self.show(v, 40) for v in list(value)[:8]) + (", …" if len(value) > 8 else "")
            text = f"[{inner}]" if isinstance(value, list) else f"({inner})"
            return text if len(text) <= limit else text[: limit - 1] + "…"
        return _short(value, limit)

    def describe(self, value):
        return {"repr": self.show(value), "kind": value_kind(value), "figures": self.figures_in(value)}

    def scan(self):
        """Number the objects the engine already holds when it starts (in its module data)."""
        for d in self.index.data:
            self.figures_in(d["value"])
            d["figures"] = self.figures_in(d["value"])


# ---------- watching one request: every step ----------

class Tracer:
    def __init__(self, index, objects):
        self.index, self.objects = index, objects
        self.files = set(index.files)
        self.steps, self.depth, self.seen = [], 0, {}

    def __call__(self, frame, event, arg):
        if event != "call" or _norm(frame.f_code.co_filename) not in self.files or len(self.steps) >= STEP_LIMIT:
            return None
        code = frame.f_code
        self.depth += 1
        names = code.co_varnames[: code.co_argcount + code.co_kwonlyargcount]
        local = frame.f_locals
        holder, creates = None, False
        if names and names[0] == "self" and "self" in local:
            known = self.objects.number(local["self"], create=False)
            holder = self.objects.number(local["self"])
            creates = known is None and holder is not None
        args = {n: self.objects.describe(local[n]) for n in names if n != "self" and n in local}
        self.steps.append({"kind": "call", "func": code.co_name, "file": code.co_filename, "line": frame.f_lineno,
                           "depth": self.depth, "holder": holder, "creates": creates, "args": args})
        return self._local

    def _local(self, frame, event, arg):
        if len(self.steps) >= STEP_LIMIT:
            return None
        if event == "line":
            self._settle(frame)
            self.steps.append({"kind": "line", "func": frame.f_code.co_name, "file": frame.f_code.co_filename, "line": frame.f_lineno,
                               "code": linecache.getline(frame.f_code.co_filename, frame.f_lineno).strip(), "values": {}})
            self.seen[frame] = (len(self.steps) - 1, self._vars(frame))
        elif event == "return":
            self._settle(frame)
            self.steps.append({"kind": "return", "func": frame.f_code.co_name, "file": frame.f_code.co_filename, "line": frame.f_lineno,
                               "ret": self.objects.describe(arg)})
            self.seen.pop(frame, None)
            self.depth -= 1
        return self._local

    def _settle(self, frame):
        """A line is reported before it runs: what it changed shows at the next report."""
        if frame not in self.seen:
            self.seen[frame] = (None, self._vars(frame))
            return
        index, before = self.seen[frame]
        after = self._vars(frame)
        changed = {k: v for k, v in after.items() if before.get(k, {}).get("repr") != v["repr"]}
        if index is not None and changed:
            self.steps[index]["values"] = changed

    def _vars(self, frame):
        out = {}
        for k, v in frame.f_locals.items():
            if k == "self" or k.startswith("__") or inspect.ismodule(v) or inspect.isclass(v) or inspect.isfunction(v):
                continue
            out[k] = self.objects.describe(v)
        return out


def build_trace(raw, index):
    """The steps a person follows: comprehensions folded into the line that holds them, and every call a
    node (who holds the piece, what it was given, what it gave back)."""
    steps, nodes, stack = [], [], []
    for s in raw:
        if s["kind"] == "call":
            if s["func"].startswith("<"):
                stack.append(None)
                continue
            qual = index.qual_at(s["file"], s["line"]) or s["func"]
            piece = index.pieces.get(qual, {})
            parent = next((n for n in reversed(stack) if n is not None), None)
            node = {"id": len(nodes), "qual": qual, "holder": s["holder"] or f"module:{piece.get('module', '')}", "creates": s["creates"],
                    "args": s["args"], "ret": None, "parent": parent["id"] if parent else None, "start": len(steps), "end": None}
            nodes.append(node)
            stack.append(node)
            steps.append({"kind": "call", "node": node["id"], "line": s["line"]})
        elif s["kind"] == "line":
            if stack and stack[-1] is not None:
                steps.append({"kind": "line", "node": stack[-1]["id"], "line": s["line"], "code": s["code"], "values": s["values"]})
        elif s["kind"] == "return":
            top = stack.pop() if stack else None
            if top is not None:
                top["ret"], top["end"] = s["ret"], len(steps)
                steps.append({"kind": "return", "node": top["id"], "line": s["line"], "ret": s["ret"]})
    return {"steps": steps, "nodes": nodes, "cut": len(raw) >= STEP_LIMIT}


def _plain(value, objects):
    """A result as the page can read it (sets and tuples become lists; the app's objects their figure)."""
    if isinstance(value, dict):
        return {str(k): _plain(v, objects) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_plain(v, objects) for v in value]
    if isinstance(value, (set, frozenset)):
        return sorted((_plain(v, objects) for v in value), key=str)
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    key = objects.number(value)
    return {"figure": key, "repr": _short(value)} if key else _short(value)


# ---------- the dev view's server ----------

class DevView:
    def __init__(self, app_html, modules, title):
        main = sys.modules.get("__main__")
        self.base = os.path.dirname(os.path.abspath(main.__file__)) if main is not None and getattr(main, "__file__", None) else os.getcwd()
        self.app_html = os.path.join(self.base, app_html)
        self.title = title
        self.index = Index(modules)
        self.objects = Objects(self.index)
        self.objects.scan()
        self.lock = threading.Lock()

    def info(self):
        idx = self.index
        names = list(idx.classes)
        colours = {}
        for i, name in enumerate(names):
            colours[name] = (_cast.get(name) or {}).get("colour") or PALETTE[i % len(PALETTE)]
        figures = [{"key": key, "class": key.split("#")[0], "number": int(key.split("#")[1]), "label": self.objects.label(key)} for key in self.objects.numbers.values()]
        main_doc = next((m["doc"] for m in idx.module_info if m["doc"]), "")
        return {
            "title": self.title,
            "intro": main_doc,
            "classes": [{**c, "colour": colours[c["name"]], "role": (_cast.get(c["name"]) or {}).get("role", ""), "about": _abouts.get(f"figure:{c['name']}", "")}
                        for c in idx.classes.values()],
            "modules": [{**m, "colour": MODULE_COLOUR, "about": _abouts.get(f"figure:module:{m['name']}", "")} for m in idx.module_info],
            "figures": figures,
            "pieces": {q: {**p, "about": _abouts.get(f"piece:{q}", "")} for q, p in idx.pieces.items()},
            "data": [{k: v for k, v in d.items() if k != "value"} | {"about": _abouts.get(f"data:{d['name']}", ""), "preview": self.objects.show(d["value"], 140)}
                     for d in idx.data],
            "sources": idx.sources,
            "abouts": _abouts,
            "chapters": _chapters,
            "exposed": {name: _qual(fn) for name, fn in _exposed.items()},
        }

    def call(self, name, args):
        fn = _exposed.get(name)
        if fn is None:
            return {"error": f"The screen asked for {name}, which the engine does not offer (expose it first)."}
        with self.lock:
            before = set(self.objects.numbers.values())
            tracer = Tracer(self.index, self.objects)
            old = sys.gettrace()
            sys.settrace(tracer)
            error = None
            try:
                result = fn(**(args or {}))
            except Exception as e:  # shown on the page, as part of what happened
                result, error = None, f"{type(e).__name__}: {e}"
            finally:
                sys.settrace(old)
            trace = build_trace(tracer.steps, self.index)
            made = [k for k in self.objects.numbers.values() if k not in before]
        return {"result": _plain(result, self.objects), "error": error, "trace": trace, "created": made,
                "label": f"{name}(" + ", ".join(f"{k}={_short(v, 40)}" for k, v in (args or {}).items()) + ")"}


def serve(app_html, modules, title="Prototype", port=0, open_browser=True):
    """Start the dev view on this computer only (127.0.0.1) and open it in the browser."""
    view = DevView(app_html, modules, title)

    class Handler(BaseHTTPRequestHandler):
        def _send(self, body, kind="text/html; charset=utf-8", status=200):
            data = body if isinstance(body, bytes) else body.encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            path = self.path.split("?")[0]
            if path in ("/", "/index.html"):
                return self._send(open(os.path.join(HERE, "devview.html"), encoding="utf-8").read())
            if path == "/app":
                return self._send(open(view.app_html, encoding="utf-8").read())
            if path == "/devview-client.js":
                return self._send(open(os.path.join(HERE, "devview-client.js"), encoding="utf-8").read(), "text/javascript; charset=utf-8")
            if path == "/api/info":
                return self._send(json.dumps(view.info()), "application/json")
            self._send("not here", status=404)

        def do_POST(self):
            if self.path != "/api/call":
                return self._send("not here", status=404)
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
            self._send(json.dumps(view.call(body.get("fn", ""), body.get("args") or {})), "application/json")

        def log_message(self, *args):
            pass

    httpd = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    url = f"http://127.0.0.1:{httpd.server_port}/"
    print(f"{title}: the dev view is at {url}  (the screen alone: {url}app)", flush=True)
    if open_browser and "--no-browser" not in sys.argv:
        webbrowser.open(url)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
