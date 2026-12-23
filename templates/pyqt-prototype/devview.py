"""devview: the dev version of a PyQt prototype, made for seeing what the app does and understanding the
code behind it, both at once.

Run a prototype as usual and you get the app. Run it with --dev and it opens in three panes:

    left    everything the code is made of, in five tabs:
              Code    every file: its imports, its data, every class with its attributes and methods,
                      every function, and for each one what it takes, what it calls, who calls it,
                      what it sets and what it gives back
              Screen  every widget on the screen, what it is and where in the code it is made
              Events  everything a widget can set off, and the function that runs
              State   every value the app holds right now; what the last action changed is marked
              Calls   which function calls which, as a tree from where things start
            Click anything to read about it and its code (and a widget flashes in the app).
    middle  the app itself, working as usual.
    right   what happened the last time you did something: every step of the calculation, in order,
            replayed one by one with the values each step worked with, and the whole action on one line.

Hover over any part of the app: it is outlined, the code behind it appears beside the mouse, and the
left side jumps to it. Nothing is in the way: you can click, tick and type as usual meanwhile.

The walkthrough takes you through each and everything there is, so you never wonder what to do next:
the panes, the app's own story (its author writes it with `walkthrough`), every widget, every event and
every piece of code. Each step points at what it talks about; "Show me" does the action for you. It
opens the first time you run with --dev; the Walkthrough button starts it again. With a voice rendered
(python app.py --render-walkthrough, using a local Kokoro voice), each step is also read aloud and the
walkthrough moves on by itself; the audio is kept in the walkthrough folder beside the app.

A prototype uses it like this:

    from devview import on, explain, run, walkthrough, step

    on(self.go_button, "clicked", self.recommend)   # instead of .clicked.connect(): the dev view
                                                    # learns the link, and traces the call
    explain(self.results, self.show_results)        # the code behind a widget with no event of its own
    walkthrough(                                    # the story of the app, in the order to learn it
        step("Tick what they liked", "...", target=self.films, show=lambda: ...),
        step("How a score is worked out", "...", target=engine.closeness),
    )
    run(MainWindow, modules=[__name__, "engine"])   # the modules whose code the dev view shows

Without --dev nothing here changes what the app does: `on` is a plain connect and `run` shows the window.
"""
import ast
import hashlib
import html
import inspect
import json
import linecache
import os
import re
import sys
import time
import wave

from PyQt6.QtCore import QEvent, QObject, QPoint, QRect, QSettings, Qt, QTimer, QUrl
from PyQt6.QtGui import QColor, QCursor, QFont, QKeySequence, QShortcut, QSyntaxHighlighter, QTextCharFormat, QTextFormat
from PyQt6.QtWidgets import (
    QAbstractButton, QApplication, QCheckBox, QComboBox, QFrame, QHBoxLayout, QLabel, QLineEdit,
    QListWidget, QMainWindow, QPlainTextEdit, QPushButton, QSplitter, QTabWidget, QTextEdit,
    QTreeWidget, QTreeWidgetItem, QVBoxLayout, QWidget,
)

DEV = "--dev" in sys.argv
RENDER = "--render-walkthrough" in sys.argv
STEP_LIMIT = 4000          # a loop that runs a million times is shown up to here
ANIMATE_MS = 2500          # the whole replay of one action takes about this long
INFO = Qt.ItemDataRole.UserRole

_links = []                # (widget, event name, handler), in the order the app made them
_explained = {}            # id(widget) -> the function or class whose code is behind it
_story = []                # the prototype's own walkthrough steps (see walkthrough)
_hub = None                # the dev window, when running with --dev


# ---------- what a prototype calls ----------

def on(widget, event, handler):
    """Connect widget.<event> (a Qt signal such as "clicked") to handler, and tell the dev view."""
    _links.append((widget, event, handler))
    _explained.setdefault(id(widget), handler)

    def run_handler(*args):
        args = _fit(handler, args)
        if _hub is None:
            return handler(*args)
        return _hub.traced(widget, event, handler, args)

    getattr(widget, event).connect(run_handler)
    return run_handler


def explain(widget, code):
    """Say which function or class is behind a widget that sends no event (a results list, a chart)."""
    _explained[id(widget)] = code
    return widget


def step(title, text, target=None, show=None):
    """One step of the app's own walkthrough.

    title   a few words: what this step is about
    text    what to understand here, in plain words (a few sentences)
    target  what it points at: a widget of the app (outlined), a function or class (its code opens on
            the left), or "left", "middle" or "right" (that pane is outlined)
    show    optional: a function that does the action for you (ticks, types, presses), so its
            calculation plays out on the right; the step gets a "Show me" button
    """
    return {"section": "The story of this app", "title": title, "text": text, "target": target, "show": show}


def walkthrough(*steps):
    """The app's own walkthrough: the order in which to learn it. The dev view puts the panes before it,
    and every widget, event and piece of code after it, so nothing is left out."""
    _story[:] = list(steps)


def run(window_class, modules=None, title=None):
    """Start the app: the window alone, or with --dev the window inside the dev view."""
    global _hub
    app = QApplication.instance() or QApplication(sys.argv)
    window = window_class()
    if DEV or RENDER:
        _hub = DevHub(window, modules or [window_class.__module__], title or window.windowTitle())
        if RENDER:
            return render_voice(_hub.build_tour(), _hub.voice_dir)
        _hub.show()
        _hub.start_tour_first_time()
    else:
        window.show()
    return app.exec()


def _fit(fn, args):
    """A signal may send more than the handler takes (clicked sends a bool): pass only what it takes."""
    try:
        params = list(inspect.signature(fn).parameters.values())
    except (TypeError, ValueError):
        return args
    if any(p.kind == p.VAR_POSITIONAL for p in params):
        return args
    n = sum(1 for p in params if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD))
    return args[:n]


def _label(widget):
    """How a widget is called: its object name, its text, or its kind."""
    if widget.objectName() and not widget.objectName().startswith("qt_"):
        return widget.objectName()
    text = widget.text() if hasattr(widget, "text") and callable(widget.text) else ""
    if isinstance(text, str) and text.strip():
        return f"{type(widget).__name__} “{text.strip()[:30]}”"
    return type(widget).__name__


def _short(value, limit=70):
    try:
        text = repr(value)
    except Exception:
        text = f"<{type(value).__name__}>"
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _clip(text, limit=80):
    text = " ".join(str(text).split())
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _norm(path):
    return os.path.normcase(os.path.abspath(path))


def _first_para(doc):
    return " ".join((doc or "").strip().split("\n\n")[0].split())


# ---------- tracing: every step of one action ----------

class Step:
    """One thing that happened: a function was called, a line ran, or a function returned."""
    __slots__ = ("kind", "func", "file", "line", "text", "depth", "values")

    def __init__(self, kind, func, file, line, text, depth):
        self.kind, self.func, self.file, self.line, self.text, self.depth = kind, func, file, line, text, depth
        self.values = {}


class Tracer:
    """Records the steps of the app's own code (not Qt's, not Python's) while one handler runs."""

    def __init__(self, files):
        self.files = files
        self.steps = []
        self.depth = 0
        self.seen = {}  # frame -> (index of its last step, its variables then)

    def __call__(self, frame, event, arg):  # Python calls this when any function starts
        if event != "call" or _norm(frame.f_code.co_filename) not in self.files or len(self.steps) >= STEP_LIMIT:
            return None
        self.depth += 1
        step = self._add("call", frame)
        step.values = self._vars(frame)  # what it was called with
        return self._local

    def _local(self, frame, event, arg):
        if len(self.steps) >= STEP_LIMIT:
            return None
        if event == "line":
            self._settle(frame)
            self._add("line", frame)
        elif event == "return":
            self._settle(frame)
            step = self._add("return", frame)
            step.values = {"returns": _short(arg)}
            self.seen.pop(frame, None)
            self.depth -= 1
        return self._local

    def _add(self, kind, frame):
        code = frame.f_code
        text = linecache.getline(code.co_filename, frame.f_lineno).rstrip()
        step = Step(kind, code.co_name, code.co_filename, frame.f_lineno, text, self.depth)
        self.steps.append(step)
        if kind == "line":
            self.seen[frame] = (len(self.steps) - 1, self._vars(frame))
        return step

    def _settle(self, frame):
        """A line event comes before its line runs: what that line changed shows at the next event."""
        if frame not in self.seen:
            self.seen[frame] = (None, self._vars(frame))
            return
        index, before = self.seen[frame]
        after = self._vars(frame)
        changed = {k: v for k, v in after.items() if before.get(k) != v}
        if index is not None and changed:
            self.steps[index].values = changed

    @staticmethod
    def _vars(frame):
        """A function's variables, written out now (a list changed in place must still show as changed)."""
        out = {}
        for k, v in frame.f_locals.items():
            if k == "self" or k.startswith("__") or inspect.ismodule(v) or inspect.isclass(v) or inspect.isfunction(v):
                continue
            out[k] = _short(v)
        return out


def flow_text(steps):
    """One action's calls on one line: `recommend → liked, recommend (taste_profile, closeness ×10)`.
    A function called many times in a row is written once with how many times; a comprehension's calls
    count as the calls of the function round it."""
    root = []
    stack = [root]
    for s in steps:
        if s.kind == "call":
            node = [s.func, []]
            stack[-1].append(node)
            stack.append(node[1])
        elif s.kind == "return" and len(stack) > 1:
            stack.pop()

    def render(nodes):
        flat = []
        for name, kids in nodes:
            if name.startswith("<"):  # <listcomp>, <genexpr>: not a function you wrote by name
                flat.extend(kids)
            else:
                flat.append([name, kids])
        out = []
        for name, kids in flat:
            inner = render(kids)
            text = name + (f" ({inner})" if inner else "")
            if out and out[-1][0] == text:
                out[-1][1] += 1
            else:
                out.append([text, 1])
        return ", ".join(t + (f" ×{n}" if n > 1 else "") for t, n in out)

    if len(root) == 1 and not root[0][0].startswith("<"):
        inner = render(root[0][1])
        return root[0][0] + (f" → {inner}" if inner else "")
    return render(root)


# ---------- reading the code: everything there is ----------

class Def:
    """A class, method or function of the app, with everything that can be said about it."""

    def __init__(self, kind, name, qual, file, node, owner=None):
        self.kind, self.name, self.qual, self.file, self.node, self.owner = kind, name, qual, file, node, owner
        self.doc = ast.get_docstring(node) or ""
        self.start, self.end = node.lineno, node.end_lineno
        self.params, self.returns, self.variables = [], [], []
        self.sets = []            # (attribute, line, value) for each self.<attribute> = ...
        self.calls = []           # every call it makes, as written
        self.own_calls = []       # the app's own functions among them (Def)
        self.called_by = []       # Defs that call it
        self.bases = []
        self.reads = set()        # names it reads (to find who uses a piece of data)

    @property
    def signature(self):
        shown = [p for p in self.params if p != "self"]
        return f"{self.name}({', '.join(shown)})"


def _own_nodes(node):
    """The nodes of a function's own body, not those of the functions and classes defined inside it."""
    stack = list(ast.iter_child_nodes(node))
    while stack:
        n = stack.pop()
        yield n
        if not isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            stack.extend(ast.iter_child_nodes(n))


def _params(node):
    a = node.args
    names = [x.arg for x in a.posonlyargs + a.args]
    defaults = [None] * (len(names) - len(a.defaults)) + [ast.unparse(d) for d in a.defaults]
    out = [n if d is None else f"{n}={d}" for n, d in zip(names, defaults)]
    if a.vararg:
        out.append("*" + a.vararg.arg)
    out += [k.arg + (f"={ast.unparse(d)}" if d is not None else "") for k, d in zip(a.kwonlyargs, a.kw_defaults)]
    if a.kwarg:
        out.append("**" + a.kwarg.arg)
    return out


def _call_text(call):
    """How a call is written, without its arguments: liked, self.liked, engine.recommend, len."""
    try:
        return ast.unparse(call.func)
    except Exception:
        return ""


class CodeIndex:
    """Everything in the app's own files, read from the code itself."""

    def __init__(self, files):
        self.files = sorted(files)
        self.trees, self.docs, self.imports, self.data = {}, {}, {}, {}
        self.defs, self.lookup = [], {}
        self.connections = []     # (Def, line, what is connected, to what) found in the code
        aliases, from_names = {}, {}
        stems = {os.path.splitext(os.path.basename(f))[0]: f for f in self.files}
        for f in self.files:
            try:
                tree = ast.parse(open(f, encoding="utf-8").read(), f)
            except (OSError, SyntaxError):
                tree = None
            self.trees[f] = tree
            self.docs[f] = ast.get_docstring(tree) if tree else ""
            self.imports[f], self.data[f], aliases[f], from_names[f] = [], [], {}, {}
            if tree is None:
                continue
            for top in tree.body:
                if isinstance(top, ast.Import):
                    for a in top.names:
                        aliases[f][a.asname or a.name] = stems.get(a.name.split(".")[-1])
                    self.imports[f].append((ast.unparse(top), top.lineno))
                elif isinstance(top, ast.ImportFrom):
                    for a in top.names:
                        from_names[f][a.asname or a.name] = stems.get((top.module or "").split(".")[-1])
                    self.imports[f].append((ast.unparse(top), top.lineno))
                elif isinstance(top, (ast.Assign, ast.AnnAssign)):
                    targets = top.targets if isinstance(top, ast.Assign) else [top.target]
                    for t in targets:
                        if isinstance(t, ast.Name) and top.value is not None:
                            self.data[f].append((t.id, _clip(ast.unparse(top.value), 90), top.lineno, top.end_lineno))
                elif isinstance(top, ast.ClassDef):
                    cls = self._add(Def("class", top.name, top.name, f, top))
                    cls.bases = [ast.unparse(b) for b in top.bases]
                    for part in top.body:
                        if isinstance(part, (ast.FunctionDef, ast.AsyncFunctionDef)):
                            self._add(Def("method", part.name, f"{top.name}.{part.name}", f, part, owner=cls))
                        elif isinstance(part, ast.Assign):
                            for t in part.targets:
                                if isinstance(t, ast.Name):
                                    cls.sets.append((t.id, part.lineno, _clip(ast.unparse(part.value), 90)))
                elif isinstance(top, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    self._add(Def("function", top.name, top.name, f, top))

        for d in self.defs:
            if d.kind == "class":
                continue
            d.params = _params(d.node)
            plain = {p.split("=")[0].lstrip("*") for p in d.params}
            for n in _own_nodes(d.node):
                if isinstance(n, ast.Return) and n.value is not None:
                    d.returns.append(_clip(ast.unparse(n.value)))
                elif isinstance(n, ast.Call):
                    text = _call_text(n)
                    if text and text not in d.calls:
                        d.calls.append(text)
                    if text.endswith(".connect") and n.args:
                        self.connections.append((d, n.lineno, text[: -len(".connect")], _clip(ast.unparse(n.args[0]), 60)))
                    elif text == "on" and len(n.args) >= 3:
                        what = f"{ast.unparse(n.args[0])}.{ast.literal_eval(n.args[1]) if isinstance(n.args[1], ast.Constant) else ast.unparse(n.args[1])}"
                        self.connections.append((d, n.lineno, what, _clip(ast.unparse(n.args[2]), 60)))
                elif isinstance(n, ast.Name):
                    if isinstance(n.ctx, ast.Store):
                        if n.id not in plain and n.id not in d.variables:
                            d.variables.append(n.id)
                    else:
                        d.reads.add(n.id)
                elif isinstance(n, ast.Assign):
                    for t in n.targets:
                        if isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and t.value.id == "self":
                            d.sets.append((t.attr, n.lineno, _clip(ast.unparse(n.value), 90)))
            for text in d.calls:
                target = self._resolve(d, text, aliases, from_names)
                if target is not None and target is not d and target not in d.own_calls:
                    d.own_calls.append(target)
                    target.called_by.append(d)

    def _add(self, d):
        self.defs.append(d)
        self.lookup[(d.file, d.qual)] = d
        return d

    def _resolve(self, d, text, aliases, from_names):
        """Which of the app's own functions a call means, if any."""
        parts = text.split(".")
        if len(parts) == 2 and parts[0] == "self" and d.owner is not None:
            return self.lookup.get((d.file, f"{d.owner.name}.{parts[1]}"))
        if len(parts) == 2 and aliases[d.file].get(parts[0]):
            return self.lookup.get((aliases[d.file][parts[0]], parts[1]))
        if len(parts) == 1:
            return self.lookup.get((d.file, parts[0])) or (from_names[d.file].get(parts[0]) and self.lookup.get((from_names[d.file][parts[0]], parts[0])))
        return None

    def find(self, code):
        """The Def for a live function, method or class."""
        code = getattr(code, "__func__", code)
        try:
            file = _norm(inspect.getsourcefile(code))
        except TypeError:
            return None
        qual = getattr(code, "__qualname__", getattr(code, "__name__", ""))
        return self.lookup.get((file, qual))

    def classes(self, file):
        return [d for d in self.defs if d.file == file and d.kind == "class"]

    def methods(self, cls):
        return [d for d in self.defs if d.owner is cls]

    def functions(self, file):
        return [d for d in self.defs if d.file == file and d.kind == "function"]


def describe(d, index, handlers=None):
    """A few plain sentences about a class, method or function: what it is for and how it connects."""
    parts = []
    doc = _first_para(d.doc)
    if d.kind == "class":
        parts.append(doc or f"The class {d.name}.")
        if d.bases:
            parts.append(f"It is a kind of {', '.join(d.bases)}.")
        methods = index.methods(d)
        if methods:
            parts.append(f"It has {len(methods)} method{'s' if len(methods) != 1 else ''}: {', '.join(m.name for m in methods)}.")
        attrs = sorted({a for m in methods for a, _, _ in m.sets})
        if attrs:
            parts.append(f"It keeps {', '.join(attrs)}.")
        return " ".join(parts)
    parts.append(doc or f"The {d.kind} {d.qual}.")
    taken = [p for p in d.params if p != "self"]
    if taken:
        parts.append(f"It takes {', '.join(taken)}.")
    for widget, event in (handlers or []):
        parts.append(f"It runs when {_label(widget)} sends {event}.")
    if d.own_calls:
        parts.append("It calls " + ", ".join(c.qual for c in d.own_calls) + ".")
    if d.called_by:
        parts.append("It is called by " + ", ".join(c.qual for c in d.called_by) + ".")
    if d.sets:
        parts.append("It sets " + ", ".join(sorted({"self." + a for a, _, _ in d.sets})) + ".")
    if d.returns:
        more = f" (or, elsewhere in it, {len(d.returns) - 1} other result{'s' if len(d.returns) > 2 else ''})" if len(d.returns) > 1 else ""
        parts.append(f"It gives back {d.returns[0]}{more}.")
    return " ".join(parts)


# ---------- the code panes ----------

class PythonHighlighter(QSyntaxHighlighter):
    KEYWORDS = r"\b(and|as|assert|break|class|continue|def|del|elif|else|except|False|finally|for|from|global|if|import|in|is|lambda|None|nonlocal|not|or|pass|raise|return|self|True|try|while|with|yield)\b"

    def __init__(self, doc):
        super().__init__(doc)

        def fmt(color, bold=False, italic=False):
            f = QTextCharFormat()
            f.setForeground(QColor(color))
            if bold:
                f.setFontWeight(QFont.Weight.DemiBold)
            f.setFontItalic(italic)
            return f

        self.rules = [
            (re.compile(self.KEYWORDS), fmt("#8a3ffc", bold=True)),
            (re.compile(r"\b(def|class)\s+(\w+)"), fmt("#0f62fe", bold=True)),
            (re.compile(r"\b\d+(\.\d+)?\b"), fmt("#b45309")),
            (re.compile(r"(\"[^\"\n]*\"|'[^'\n]*')"), fmt("#15803d")),
            (re.compile(r"#[^\n]*"), fmt("#8d8d8d", italic=True)),
        ]

    def highlightBlock(self, text):
        for pattern, f in self.rules:
            for m in pattern.finditer(text):
                self.setFormat(m.start(), m.end() - m.start(), f)


class CodeView(QPlainTextEdit):
    """Read-only code with line numbers in the text and one line highlighted."""

    def __init__(self):
        super().__init__()
        self.setReadOnly(True)
        self.setLineWrapMode(QPlainTextEdit.LineWrapMode.NoWrap)
        self.setFont(QFont("Consolas", 10))
        PythonHighlighter(self.document())
        self.first = 1

    def show_lines(self, file, start, end, current=None):
        lines = [linecache.getline(file, n).rstrip("\n") for n in range(start, end + 1)]
        self.first = start
        self.setPlainText("\n".join(f"{n:>4}  {t}" for n, t in zip(range(start, end + 1), lines)))
        self.mark(current)

    def mark(self, line):
        if line is None:
            self.setExtraSelections([])
            return
        block = self.document().findBlockByNumber(line - self.first)
        if not block.isValid():
            return
        sel = QTextEdit.ExtraSelection()
        sel.format.setBackground(QColor("#fff3bf"))
        sel.format.setProperty(QTextFormat.Property.FullWidthSelection, True)
        sel.cursor = self.textCursor()
        sel.cursor.setPosition(block.position())
        self.setExtraSelections([sel])
        self.setTextCursor(sel.cursor)
        self.centerCursor()


def source_span(code):
    """(file, first line, last line) of a function, method or class; (None, 0, 0) if it has none."""
    code = getattr(code, "__func__", code)
    try:
        file = inspect.getsourcefile(code)
        lines, start = inspect.getsourcelines(code)
        return file, start, start + len(lines) - 1
    except (TypeError, OSError):
        return None, 0, 0


class Outline(QFrame):
    """A frame round the part of the app something is about. The mouse goes straight through it, so it
    never gets in the way of clicking (and never makes the part under it lose the mouse)."""

    def __init__(self, parent):
        super().__init__(parent)
        self.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents)
        self.setStyleSheet("QFrame { border: 2px solid #f59e0b; border-radius: 4px; background: rgba(245, 158, 11, 18); }")
        self.hide()

    def around(self, widget):
        if widget is None or not widget.isVisible():
            return self.hide()
        top_left = widget.mapTo(self.parentWidget(), QPoint(0, 0))
        self.setGeometry(QRect(top_left, widget.size()).adjusted(-2, -2, 2, 2))
        self.show()
        self.raise_()


class HoverPopup(QPlainTextEdit):
    """The code behind whatever the mouse is over. It lets the mouse through, like the outline."""

    def __init__(self):
        super().__init__(None)
        self.setWindowFlags(Qt.WindowType.ToolTip | Qt.WindowType.FramelessWindowHint | Qt.WindowType.WindowTransparentForInput)
        self.setAttribute(Qt.WidgetAttribute.WA_TransparentForMouseEvents)
        self.setAttribute(Qt.WidgetAttribute.WA_ShowWithoutActivating)
        self.setReadOnly(True)
        self.setFont(QFont("Consolas", 9))
        self.setLineWrapMode(QPlainTextEdit.LineWrapMode.NoWrap)
        self.setStyleSheet("QPlainTextEdit { background: #fbfbfa; border: 1px solid #d0d0cc; border-radius: 6px; padding: 6px; }")
        PythonHighlighter(self.document())

    def present(self, header, file, start, end):
        body = "\n".join(linecache.getline(file, n).rstrip("\n") for n in range(start, min(end, start + 40) + 1))
        more = "\n…" if end > start + 40 else ""
        self.setPlainText(f"# {header}  ({os.path.basename(file)}:{start})\n{body}{more}")
        text = self.toPlainText()
        width = min(660, 16 + 7 * max(len(l) for l in text.split("\n")))
        self.resize(max(280, width), min(400, 20 + 15 * (text.count("\n") + 1)))
        pos = QCursor.pos()
        screen = QApplication.screenAt(pos)
        x, y = pos.x() + 22, pos.y() + 22
        if screen is not None:  # keep it on the screen
            area = screen.availableGeometry()
            x = min(x, area.right() - self.width() - 4)
            if y + self.height() > area.bottom():
                y = pos.y() - self.height() - 14
        self.move(x, y)
        self.show()


# ---------- the voice of the walkthrough ----------

def speakable(text):
    """What the voice says: code names read as words (self.recommend_button → recommend button)."""
    text = re.sub(r"\bself\.", "", text)
    text = re.sub(r"(\w)\(\)", r"\1", text)
    text = text.replace("_", " ").replace("→", "then").replace("“", "").replace("”", "")
    return " ".join(text.split())


def voice_key(step):
    return hashlib.sha1(speakable(f"{step['title']}. {step['text']}").encode("utf-8")).hexdigest()[:12]


def _kokoro_files():
    """Where the Kokoro model files are: KOKORO_MODELS, beside this file, or ~/.cache/kokoro."""
    places = [os.environ.get("KOKORO_MODELS", ""), os.path.join(os.path.dirname(os.path.abspath(__file__)), "models"), os.path.join(os.path.expanduser("~"), ".cache", "kokoro")]
    for p in places:
        if p and os.path.exists(os.path.join(p, "kokoro-v1.0.onnx")) and os.path.exists(os.path.join(p, "voices-v1.0.bin")):
            return os.path.join(p, "kokoro-v1.0.onnx"), os.path.join(p, "voices-v1.0.bin")
    return None


def render_voice(tour, folder, voice="af_heart", speed=0.95):
    """Read every walkthrough step aloud with a local Kokoro voice, into folder/NNN-key.wav (a step whose
    text has not changed keeps its file). Needs `pip install kokoro-onnx` and the two model files."""
    try:
        from kokoro_onnx import Kokoro
    except ImportError:
        print("The walkthrough voice needs Kokoro: pip install kokoro-onnx (and numpy).")
        return 2
    files = _kokoro_files()
    if files is None:
        print("Kokoro's model files were not found. Put kokoro-v1.0.onnx and voices-v1.0.bin in ~/.cache/kokoro, "
              "or in a models folder beside devview.py, or point KOKORO_MODELS at their folder.")
        return 2
    import numpy as np
    kokoro = Kokoro(*files)
    os.makedirs(folder, exist_ok=True)
    keep = set()
    for i, s in enumerate(tour, 1):
        key = voice_key(s)
        name = f"{i:03d}-{key}.wav"
        keep.add(name)
        path = os.path.join(folder, name)
        if os.path.exists(path):
            continue
        samples, rate = kokoro.create(speakable(f"{s['title']}. {s['text']}"), voice=voice, speed=speed, lang="en-us")
        pcm = (np.clip(samples, -1, 1) * 32767).astype("<i2")
        with wave.open(path, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(rate)
            w.writeframes(pcm.tobytes())
        print(f"{i}/{len(tour)}  {s['title']}")
    for old in os.listdir(folder):  # steps that no longer exist
        if old.endswith(".wav") and old not in keep:
            os.remove(os.path.join(folder, old))
    with open(os.path.join(folder, "index.json"), "w", encoding="utf-8") as f:
        json.dump([{"file": f"{i:03d}-{voice_key(s)}.wav", "title": s["title"], "text": s["text"]} for i, s in enumerate(tour, 1)], f, indent=1)
    print(f"The walkthrough voice is in {folder}")
    return 0


# ---------- the dev window ----------

class DevHub(QMainWindow):
    def __init__(self, window, modules, title):
        super().__init__()
        self.app_window = window
        self.title = title
        self.setWindowTitle(f"{title} — dev view")
        self.files = set()
        for name in modules:
            mod = sys.modules.get(name)
            if mod is not None and getattr(mod, "__file__", None):
                self.files.add(_norm(mod.__file__))
        self.files.discard(_norm(__file__))
        main = sys.modules.get(modules[0]) if modules else None
        self.main_file = _norm(main.__file__) if main is not None and getattr(main, "__file__", None) else (sorted(self.files) or [""])[0]
        self.voice_dir = os.path.join(os.path.dirname(self.main_file), "walkthrough")
        self.modules = [sys.modules[m] for m in modules if m in sys.modules]
        self.index = CodeIndex(self.files)
        self.history = []  # (label, steps), the last few actions
        self.tracing = False
        self.steps = []
        self.cursor = 0
        self.play_from, self.play_started = 0, 0.0
        self.shown_def = None  # the function the step code shows now
        self.state_before = {}
        self.changed = {}
        self.tour, self.tour_at = [], 0

        page = QWidget()
        outer = QVBoxLayout(page)
        outer.setContentsMargins(0, 0, 0, 0)
        outer.setSpacing(0)
        outer.addWidget(self._top_bar())
        self.split = QSplitter(Qt.Orientation.Horizontal)
        self.left_pane = self._left()
        self.split.addWidget(self.left_pane)
        window.setWindowFlags(Qt.WindowType.Widget)
        self.split.addWidget(window)
        self.right_pane = self._right()
        self.split.addWidget(self.right_pane)
        self.split.setSizes([400, 620, 440])
        outer.addWidget(self.split, 1)
        outer.addWidget(self._tour_bar())
        self.setCentralWidget(page)
        self.resize(1500, 900)

        self.outline = Outline(self)
        self.popup = HoverPopup()
        self.hide_timer = QTimer(self, singleShot=True, interval=220, timeout=self._unhover)
        self.flash_timer = QTimer(self, singleShot=True, interval=1600, timeout=self._end_flash)
        self.play_timer = QTimer(self, timeout=self._advance)
        self.filter = _HoverFilter(self)
        QApplication.instance().installEventFilter(self.filter)
        # stop watching the mouse before Qt takes the windows down, or the filter sees half-gone widgets
        QApplication.instance().aboutToQuit.connect(self._stop_watching)
        self.attr_of = {}  # id(widget) -> the window's attribute that holds it
        for name, value in vars(window).items():
            if isinstance(value, QWidget):
                self.attr_of.setdefault(id(value), name)
        self.fill_all()

    # ----- the top bar -----
    def _top_bar(self):
        bar = QFrame()
        bar.setStyleSheet("QFrame { background: #f7f7f5; border-bottom: 1px solid #e3e3e0; }")
        lay = QHBoxLayout(bar)
        lay.setContentsMargins(10, 6, 10, 6)
        name = QLabel(f"<b>{html.escape(self.title)}</b> — dev view")
        hint = QLabel("Hover over any part of the app to see its code · use the app as usual · click anything on the left to read about it")
        hint.setStyleSheet("color: #6f6f6f;")
        self.tour_button = QPushButton("Walkthrough")
        self.tour_button.setToolTip("A guided walk through each and everything there is")
        self.tour_button.clicked.connect(lambda: self.start_tour(0))
        lay.addWidget(name)
        lay.addSpacing(16)
        lay.addWidget(hint, 1)
        lay.addWidget(self.tour_button)
        return bar

    # ----- left: everything there is -----
    def _left(self):
        box = QWidget()
        lay = QVBoxLayout(box)
        lay.setContentsMargins(6, 6, 6, 6)
        lay.addWidget(_heading("Everything there is"))
        self.search = QLineEdit(placeholderText="Filter everything…")
        self.search.textChanged.connect(self._filter_trees)
        lay.addWidget(self.search)
        self.tabs = QTabWidget()
        self.trees = {}
        for name, headers in (("Code", ["Code", "What it is"]), ("Screen", ["Widget", "Which"]), ("Events", ["Event", "Runs"]), ("State", ["Value", "Now"]), ("Calls", ["Function", "What it is"])):
            tree = QTreeWidget()
            tree.setHeaderLabels(headers)
            tree.setColumnWidth(0, 210)
            tree.itemClicked.connect(self._open_item)
            tree.currentItemChanged.connect(lambda item, _prev: item is not None and self._open_item(item))
            self.trees[name] = tree
            self.tabs.addTab(tree, name)
        self.tabs.currentChanged.connect(lambda i: self.tabs.tabText(i) == "State" and self.fill_state(after_action=False))
        self.detail = QLabel()
        self.detail.setWordWrap(True)
        self.detail.setTextFormat(Qt.TextFormat.RichText)
        self.detail.setStyleSheet("padding: 6px 4px; color: #262626;")
        self.left_code = CodeView()
        lower = QWidget()
        lower_lay = QVBoxLayout(lower)
        lower_lay.setContentsMargins(0, 0, 0, 0)
        lower_lay.addWidget(self.detail)
        lower_lay.addWidget(self.left_code, 1)
        inner = QSplitter(Qt.Orientation.Vertical)
        inner.addWidget(self.tabs)
        inner.addWidget(lower)
        inner.setSizes([470, 330])
        lay.addWidget(inner)
        return box

    def _item(self, parent, texts, info=None, tip=""):
        item = QTreeWidgetItem(parent, [str(t) for t in texts])
        if info is not None:
            item.setData(0, INFO, info)
        if tip:
            item.setToolTip(0, tip)
            item.setToolTip(1, tip)
        return item

    def def_info(self, d):
        handlers = [(w, e) for w, e, h in _links if self.index.find(h) is d]
        return {"title": f"{d.kind} {d.qual}" if d.kind != "class" else f"class {d.name}", "text": describe(d, self.index, handlers), "file": d.file, "start": d.start, "end": d.end, "def": d}

    def fill_all(self):
        self.fill_code()
        self.fill_screen()
        self.fill_events()
        self.fill_state()
        self.fill_calls()
        for tree in self.trees.values():
            tree.expandToDepth(1)

    def fill_code(self):
        tree = self.trees["Code"]
        tree.clear()
        self.code_items = {}  # Def -> its row
        for f in self.index.files:
            doc = _first_para(self.index.docs.get(f))
            node = self._item(tree, [os.path.basename(f), doc], {"title": os.path.basename(f), "text": doc or "A file of the app.", "file": f, "start": 1, "end": min(40, len(open(f, encoding="utf-8").read().splitlines()) or 1)})
            if self.index.imports[f]:
                imp = self._item(node, ["Imports", f"{len(self.index.imports[f])} lines that bring in other code"])
                for text, line in self.index.imports[f]:
                    self._item(imp, [text, ""], {"title": text, "text": "Brings in code this file uses.", "file": f, "start": line, "end": line})
            if self.index.data[f]:
                data = self._item(node, ["Data", "values the code is built on"])
                for name, value, start, end in self.index.data[f]:
                    users = [d.qual for d in self.index.defs if d.kind != "class" and name in d.reads]
                    text = f"{name} = {value}." + (f" Used by {', '.join(users)}." if users else "")
                    self._item(data, [name, value], {"title": name, "text": text, "file": f, "start": start, "end": end}, tip=text)
            for cls in self.index.classes(f):
                cinfo = self.def_info(cls)
                crow = self._item(node, [f"class {cls.name}" + (f"({', '.join(cls.bases)})" if cls.bases else ""), _first_para(cls.doc)], cinfo, tip=cinfo["text"])
                self.code_items[cls] = crow
                attrs = {}
                for m in self.index.methods(cls):
                    for a, line, value in m.sets:
                        attrs.setdefault(a, (m, line, value))
                if attrs or cls.sets:
                    arow = self._item(crow, ["Attributes", "what each object of this class keeps"])
                    for a, line, value in cls.sets:
                        self._item(arow, [a, value], {"title": a, "text": f"{a} = {value} (shared by the whole class).", "file": f, "start": line, "end": line})
                    for a, (m, line, value) in attrs.items():
                        self._item(arow, [f"self.{a}", value], {"title": f"self.{a}", "text": f"self.{a} = {value}, set in {m.name}().", "file": f, "start": line, "end": line})
                for m in self.index.methods(cls):
                    self._def_row(crow, m)
            for fn in self.index.functions(f):
                self._def_row(node, fn)

    def _def_row(self, parent, d):
        info = self.def_info(d)
        row = self._item(parent, [d.signature, _first_para(d.doc)], info, tip=info["text"])
        self.code_items[d] = row
        details = [
            ("Takes", ", ".join(p for p in d.params if p != "self")),
            ("Its variables", ", ".join(d.variables)),
            ("Sets", ", ".join(sorted({"self." + a for a, _, _ in d.sets}))),
            ("Gives back", " | ".join(d.returns)),
            ("Other calls (Qt, Python)", ", ".join(c for c in d.calls if not any(c.endswith(o.name) for o in d.own_calls))),
        ]
        for label, value in details:
            if value:
                self._item(row, [label, value], tip=value)
        for c in d.own_calls:
            self._item(row, [f"calls {c.signature}", _first_para(c.doc)], self.def_info(c))
        for c in d.called_by:
            self._item(row, [f"called by {c.signature}", _first_para(c.doc)], self.def_info(c))
        return row

    def fill_screen(self):
        tree = self.trees["Screen"]
        tree.clear()

        def add(parent, w):
            if w.objectName().startswith("qt_"):
                for child in w.findChildren(QWidget, options=Qt.FindChildOption.FindDirectChildrenOnly):
                    add(parent, child)
                return
            info = self.widget_info(w)
            row = self._item(parent, [type(w).__name__, info["which"]], info, tip=info["text"])
            for child in w.findChildren(QWidget, options=Qt.FindChildOption.FindDirectChildrenOnly):
                add(row, child)

        body = self.app_window.centralWidget() or self.app_window
        add(tree, body)

    def widget_info(self, w):
        """What can be said about a widget: what it is, where the code makes it, what it sets off."""
        attr = self.attr_of.get(id(w))
        text = w.text() if hasattr(w, "text") and callable(w.text) else ""
        which = (f"self.{attr}" if attr else (w.objectName() or "")) + (f"  “{text[:28]}”" if isinstance(text, str) and text.strip() else "")
        parts = [f"A {type(w).__name__}" + (f", kept in self.{attr}" if attr else "") + "."]
        events = [(e, h) for widget, e, h in _links if widget is w]
        for e, h in events:
            parts.append(f"When it sends {e}, {getattr(h, '__qualname__', h)}() runs.")
        code = _explained.get(id(w))
        if code is not None and not events:
            parts.append(f"What it shows comes from {getattr(code, '__qualname__', code)}().")
        file, start, end = self.made_at(attr)
        if file:
            parts.append(f"It is made on line {start} of {os.path.basename(file)}.")
        return {"title": which.strip() or type(w).__name__, "which": which.strip(), "text": " ".join(parts), "widget": w, "file": file, "start": start, "end": end}

    def made_at(self, attr):
        """Where the window's code makes the widget it keeps in self.<attr>."""
        if not attr:
            return None, 0, 0
        cls = self.index.find(type(self.app_window))
        for m in self.index.methods(cls) if cls else []:
            for a, line, _ in m.sets:
                if a == attr:
                    tree = self.index.trees.get(m.file)
                    end = line
                    for n in ast.walk(tree) if tree else []:
                        if isinstance(n, ast.Assign) and n.lineno == line:
                            end = n.end_lineno
                    return m.file, line, end
        return None, 0, 0

    def fill_events(self):
        tree = self.trees["Events"]
        tree.clear()
        live = self._item(tree, ["While the app runs", f"{len(_links)} events"])
        for widget, event, handler in _links:
            d = self.index.find(handler)
            text = f"When {_label(widget)} sends {event}, {getattr(handler, '__qualname__', handler)}() runs." + (f" {_first_para(d.doc)}" if d and d.doc else "")
            file, start, end = source_span(handler)
            self._item(live, [f"{_label(widget)} · {event}", f"→ {getattr(handler, '__qualname__', handler)}"], {"title": f"{_label(widget)} · {event}", "text": text, "widget": widget, "file": file, "start": start, "end": end, "def": d, "show": self._show_for(widget, event)}, tip=text)
        if self.index.connections:
            found = self._item(tree, ["Where the code connects them", f"{len(self.index.connections)} places"])
            for d, line, what, to in self.index.connections:
                self._item(found, [what, f"→ {to}"], {"title": f"{what} → {to}", "text": f"{d.qual}() connects {what} to {to}, on line {line}.", "file": d.file, "start": line, "end": line})

    @staticmethod
    def _show_for(widget, event):
        """A way to set the event off for you, where there is an obvious one (pressing a button)."""
        if event == "clicked" and isinstance(widget, QAbstractButton):
            return widget.click
        return None

    def state_now(self):
        """Every value the app holds: {key: (group, label, value in words)}."""
        now = {}
        group = f"{type(self.app_window).__name__} (the window)"
        for name, value in vars(self.app_window).items():
            if not name.startswith("_"):
                now[f"self.{name}"] = (group, f"self.{name}", _state_of(value))
        for mod in self.modules:
            for name, value in vars(mod).items():
                if name.startswith("__") or inspect.ismodule(value) or inspect.isclass(value) or callable(value):
                    continue
                now[f"{mod.__name__}.{name}"] = (f"{mod.__name__} (data)", name, _short(value, 140))
        return now

    def fill_state(self, after_action=True):
        """Show every value. After an action, mark what it changed; the marks stay until the next one."""
        now = self.state_now()
        if after_action:
            self.changed = {k: self.state_before[k][2] for k in now if k in self.state_before and self.state_before[k][2] != now[k][2]}
            self.state_before = now
        tree = self.trees["State"]
        tree.setUpdatesEnabled(False)
        tree.clear()
        groups = {}
        for key, (group, label, value) in now.items():
            if group not in groups:
                groups[group] = self._item(tree, [group, ""])
            row = self._item(groups[group], [label, value], {"title": label, "text": f"{label} is {value} right now."}, tip=value)
            if key in getattr(self, "changed", {}):
                row.setBackground(0, QColor("#fff3bf"))
                row.setBackground(1, QColor("#fff3bf"))
                row.setToolTip(1, f"was {self.changed[key]}")
        tree.expandAll()
        tree.setUpdatesEnabled(True)

    def fill_calls(self):
        tree = self.trees["Calls"]
        tree.clear()
        starts = [d for d in self.index.defs if d.kind != "class" and not d.called_by]

        def add(parent, d, seen):
            row = self._item(parent, [d.qual + "()", _first_para(d.doc)], self.def_info(d))
            if d in seen:
                row.setText(1, "(calls back up: see above)")
                return
            for c in d.own_calls:
                add(row, c, seen | {d})

        for d in starts:
            add(tree, d, set())

    def _filter_trees(self, text):
        text = text.lower()

        def walk(item):
            shown = text in item.text(0).lower() or text in item.text(1).lower()
            for i in range(item.childCount()):
                shown = walk(item.child(i)) or shown
            item.setHidden(not shown)
            return shown

        for tree in self.trees.values():
            for i in range(tree.topLevelItemCount()):
                walk(tree.topLevelItem(i))
            if text:
                tree.expandAll()

    def _open_item(self, item):
        info = item.data(0, INFO)
        if info:
            self.show_info(info)

    def show_info(self, info, flash=True):
        """Read about something: its sentences above, its code below, and its widget outlined."""
        title = html.escape(info.get("title", ""))
        self.detail.setText(f"<b>{title}</b><br>{html.escape(info.get('text', ''))}")
        if info.get("file"):
            self.left_code.show_lines(info["file"], info["start"], info["end"])
        if flash and info.get("widget") is not None:
            self.outline.around(info["widget"])
            self.flash_timer.start()

    def select_def(self, d):
        row = self.code_items.get(d) if d else None
        if row is not None:
            self.tabs.setCurrentWidget(self.trees["Code"])
            self.trees["Code"].blockSignals(True)
            self.trees["Code"].setCurrentItem(row)
            self.trees["Code"].scrollToItem(row)
            self.trees["Code"].blockSignals(False)

    # ----- right: what just happened -----
    def _right(self):
        box = QWidget()
        lay = QVBoxLayout(box)
        lay.setContentsMargins(6, 6, 6, 6)
        lay.addWidget(_heading("What happened: every step"))
        bar = QHBoxLayout()
        self.actions = QComboBox()
        self.actions.currentIndexChanged.connect(self._pick_action)
        replay = QPushButton("Replay")
        replay.clicked.connect(lambda: self.play(0))
        bar.addWidget(self.actions, 1)
        bar.addWidget(replay)
        lay.addLayout(bar)
        self.flow = QLabel()  # the whole action at a glance: which function called which
        self.flow.setWordWrap(True)
        self.flow.setStyleSheet("background: #f1f5fe; border-radius: 6px; padding: 6px 8px; font-family: Consolas; font-size: 12px;")
        self.flow.hide()
        lay.addWidget(self.flow)
        self.step_list = QTreeWidget()
        self.step_list.setHeaderLabels(["Step", "Values"])
        self.step_list.setColumnWidth(0, 260)
        self.step_list.setRootIsDecorated(False)
        self.step_list.setFont(QFont("Consolas", 9))
        self.step_list.currentItemChanged.connect(self._step_chosen)
        self.step_doc = QLabel()  # what the function this step is in is for: its docstring
        self.step_doc.setWordWrap(True)
        self.step_doc.setStyleSheet("color: #393939; padding: 4px 2px;")
        self.step_code = CodeView()
        code_box = QWidget()
        code_lay = QVBoxLayout(code_box)
        code_lay.setContentsMargins(0, 0, 0, 0)
        code_lay.addWidget(self.step_doc)
        code_lay.addWidget(self.step_code, 1)
        inner = QSplitter(Qt.Orientation.Vertical)
        inner.addWidget(self.step_list)
        inner.addWidget(code_box)
        inner.setSizes([450, 320])
        lay.addWidget(inner)
        self.hint = QLabel("Do something in the app: every step of what it works out shows here.")
        self.hint.setWordWrap(True)
        self.hint.setStyleSheet("color: #6f6f6f;")
        lay.addWidget(self.hint)
        return box

    def traced(self, widget, event, handler, args):
        if self.tracing:  # an event set off by the action being traced is part of that action
            return handler(*args)
        tracer = Tracer(self.files)
        old = sys.gettrace()
        self.tracing = True
        sys.settrace(tracer)
        try:
            return handler(*args)
        finally:
            sys.settrace(old)
            self.tracing = False
            label = f"{_label(widget)} · {event}"
            self.history.insert(0, (label, tracer.steps))
            del self.history[10:]
            self.actions.blockSignals(True)
            self.actions.clear()
            self.actions.addItems([f"{l}  ({len(s)} steps)" for l, s in self.history])
            self.actions.blockSignals(False)
            self._show_steps(tracer.steps)
            QTimer.singleShot(0, self.fill_state)  # what this action changed is marked in State

    def _pick_action(self, index):
        if 0 <= index < len(self.history):
            self._show_steps(self.history[index][1])

    def _show_steps(self, steps):
        self.steps = steps
        self.shown_def = None
        self.step_list.clear()
        for s in steps:
            if s.kind == "call":
                text = f"{'  ' * (s.depth - 1)}▶ {s.func}()"
            elif s.kind == "return":
                text = f"{'  ' * (s.depth - 1)}◀ {s.func} gives back"
            else:
                text = f"{'  ' * s.depth}{s.line:>4}  {s.text.strip()}"
            values = ", ".join(f"{k} = {v}" for k, v in s.values.items())
            item = QTreeWidgetItem([text, values])
            item.setToolTip(0, s.text.strip())
            item.setToolTip(1, values)
            if s.kind != "line":
                item.setForeground(0, QColor("#0f62fe"))
            self.step_list.addTopLevelItem(item)
        full = len(steps) >= STEP_LIMIT
        self.hint.setText(f"{len(steps)} steps{' (the first ' + str(STEP_LIMIT) + ')' if full else ''}. Click a step to stop on it, or Replay.")
        summary = flow_text(steps)
        self.flow.setText(html.escape(summary))
        self.flow.setVisible(bool(summary))
        self.play(0)

    def play(self, start):
        if not self.steps:
            return
        # timed by the clock, so a long action skips ahead and the replay always takes about ANIMATE_MS
        self.cursor = start
        self.play_from = start
        self.play_started = time.monotonic()
        self.play_timer.setInterval(max(25, min(140, ANIMATE_MS // max(1, len(self.steps)))))
        self.play_timer.start()

    def _advance(self):
        last = len(self.steps) - 1
        done = (time.monotonic() - self.play_started) * 1000 / ANIMATE_MS
        at = min(last, self.play_from + int(done * (len(self.steps) - self.play_from)))
        if at != self.cursor or at == self.play_from:
            self.cursor = at
            self.step_list.setCurrentItem(self.step_list.topLevelItem(at))
        if at >= last:
            self.play_timer.stop()

    def _step_chosen(self, item, _previous=None):
        if item is None:
            return
        if QApplication.mouseButtons() != Qt.MouseButton.NoButton:
            self.play_timer.stop()  # you clicked a step: stay there
        s = self.steps[self.step_list.indexOfTopLevelItem(item)]
        d = self._def_at(s)
        if d is None:
            return
        if d is self.shown_def:  # same function: only the highlighted line moves
            self.step_code.mark(s.line)
            return
        self.shown_def = d
        self.step_code.show_lines(s.file, d.start, d.end, s.line)
        doc = _first_para(d.doc)
        self.step_doc.setText(f"<b>{html.escape(d.qual)}</b>" + (f": {html.escape(doc)}" if doc else ""))

    def _def_at(self, step):
        """The function a step is in: the innermost one round its line."""
        best = None
        f = _norm(step.file)
        for d in self.index.defs:
            if d.file == f and d.kind != "class" and d.start <= step.line <= d.end and (best is None or d.start > best.start):
                best = d
        return best

    # ----- hover: the code behind what the mouse is over -----
    def hover(self, widget):
        w = widget
        while w is not None and w is not self.app_window:
            code = _explained.get(id(w))
            attr = self.attr_of.get(id(w))
            if code is None and self._own_class(type(w)):
                code = type(w)
            if code is not None or attr:
                self.hide_timer.stop()
                if not self.tour_running():
                    self.outline.around(w)
                file, start, end = source_span(code) if code is not None else (None, 0, 0)
                header = f"behind {('self.' + attr) if attr else _label(w)}"
                if file is None:  # no event of its own: where it is made
                    file, start, end = self.made_at(attr)
                    header += f" ({type(w).__name__}), made here"
                if file:
                    self.popup.present(header, file, start, end)
                d = self.index.find(code) if code is not None else None
                if d is not None and not self.tour_running():
                    self.select_def(d)
                    self.show_info(self.def_info(d), flash=False)
                return
            w = w.parentWidget()
        self.hide_timer.start()

    def _unhover(self):
        self.popup.hide()
        if not self.tour_running():
            self.outline.hide()
        else:
            self._point_at(self.tour[self.tour_at].get("target"))

    def _end_flash(self):
        if self.tour_running():
            self._point_at(self.tour[self.tour_at].get("target"))
        else:
            self.outline.hide()

    def _own_class(self, cls):
        """Is this widget class written in the app's own code (not one of Qt's)?"""
        try:
            return _norm(inspect.getsourcefile(cls) or "") in self.files
        except TypeError:  # a built-in class has no file
            return False

    # ----- the walkthrough -----
    def _tour_bar(self):
        bar = QFrame()
        bar.setStyleSheet("QFrame#tour { background: #fffaf0; border-top: 2px solid #f59e0b; }")
        bar.setObjectName("tour")
        lay = QVBoxLayout(bar)
        lay.setContentsMargins(14, 8, 14, 8)
        top = QHBoxLayout()
        self.tour_section = QComboBox()
        self.tour_section.setToolTip("Jump to a part of the walkthrough")
        self.tour_section.activated.connect(self._jump_section)
        self.tour_progress = QLabel()
        self.tour_progress.setStyleSheet("color: #6f6f6f;")
        self.voice_box = QCheckBox("Voice")
        self.voice_box.toggled.connect(self._voice_toggled)
        top.addWidget(self.tour_section)
        top.addWidget(self.tour_progress)
        top.addStretch(1)
        top.addWidget(self.voice_box)
        lay.addLayout(top)
        self.tour_title = QLabel()
        self.tour_title.setStyleSheet("font-size: 15px; font-weight: 600; padding-top: 2px;")
        self.tour_text = QLabel()
        self.tour_text.setWordWrap(True)
        self.tour_text.setStyleSheet("font-size: 13px; color: #262626;")
        lay.addWidget(self.tour_title)
        lay.addWidget(self.tour_text)
        buttons = QHBoxLayout()
        self.tour_back = QPushButton("◀ Back")
        self.tour_show = QPushButton("Show me")
        self.tour_next = QPushButton("Next ▶")
        self.tour_next.setDefault(True)
        close = QPushButton("Close the walkthrough")
        self.tour_back.clicked.connect(lambda: self.go_tour(self.tour_at - 1))
        self.tour_next.clicked.connect(lambda: self.go_tour(self.tour_at + 1))
        self.tour_show.clicked.connect(self._tour_show)
        close.clicked.connect(self.close_tour)
        buttons.addWidget(self.tour_back)
        buttons.addWidget(self.tour_show)
        buttons.addWidget(self.tour_next)
        buttons.addStretch(1)
        buttons.addWidget(close)
        lay.addLayout(buttons)
        bar.hide()
        self.tour_frame = bar
        QShortcut(QKeySequence("Alt+Right"), self, activated=lambda: self.tour_running() and self.go_tour(self.tour_at + 1))
        QShortcut(QKeySequence("Alt+Left"), self, activated=lambda: self.tour_running() and self.go_tour(self.tour_at - 1))
        return bar

    def build_tour(self):
        """Each and everything there is, in the order to learn it."""
        t = []

        def add(section, title, text, target=None, show=None, info=None):
            t.append({"section": section, "title": title, "text": text, "target": target, "show": show, "info": info})

        main_doc = _first_para(self.index.docs.get(self.main_file))
        add("Welcome", f"This is {self.title}", (main_doc + " " if main_doc else "") + "This walkthrough goes through each and everything in it: what you see, what it does, and every piece of code behind it. Use Next and Back, or Alt+Right and Alt+Left.", "middle")
        add("Welcome", "The app, in the middle", "In the middle is the app itself, working as usual. Click, tick and type in it whenever you like, even during this walkthrough.", "middle")
        add("Welcome", "Everything there is, on the left", "On the left is everything the code is made of. Code lists every file, class and function with what it takes, calls and gives back. Screen lists every widget, Events what each one sets off, State every value right now, and Calls which function calls which. Click anything to read about it and see its code.", "left")
        add("Welcome", "What happened, on the right", "On the right, every action you take is replayed step by step: each line of code that ran, in order, with the values it worked with. The blue line on top is the whole action at a glance.", "right")
        add("Welcome", "Hover over anything", "Move the mouse over any part of the app. It is outlined, its code appears beside the mouse, and the left side jumps to it.", "middle")
        for s in _story:
            add("The story of this app", s["title"], s["text"], s.get("target"), s.get("show"))
        for w in self._screen_widgets():
            info = self.widget_info(w)
            events = [(e, h) for widget, e, h in _links if widget is w]
            add("On the screen", info["which"] or type(w).__name__, info["text"], w, events and self._show_for(w, events[0][0]), info)
        for widget, event, handler in _links:
            d = self.index.find(handler)
            text = f"When {_label(widget)} sends {event}, {getattr(handler, '__qualname__', handler)}() runs. " + (describe(d, self.index) if d else "")
            add("Events", f"{_label(widget)} · {event}", text, widget, self._show_for(widget, event), {"title": f"{_label(widget)} · {event}", "text": text, "widget": widget, "file": d.file if d else None, "start": d.start if d else 0, "end": d.end if d else 0})
        for f in self.index.files:
            name = os.path.basename(f)
            classes, functions = self.index.classes(f), self.index.functions(f)
            doc = _first_para(self.index.docs.get(f))
            add("The code", name, (doc + " " if doc else "") + f"It has {len(classes)} class{'es' if len(classes) != 1 else ''} and {len(functions)} function{'s' if len(functions) != 1 else ''}.", None, None, {"title": name, "text": doc, "file": f, "start": 1, "end": 25})
            if self.index.imports[f]:
                add("The code", f"{name}: what it brings in", "It starts by bringing in: " + "; ".join(text for text, _ in self.index.imports[f]) + ".", None, None, {"title": "imports", "text": "", "file": f, "start": self.index.imports[f][0][1], "end": self.index.imports[f][-1][1]})
            for dname, value, start, end in self.index.data[f]:
                users = [d.qual for d in self.index.defs if d.kind != "class" and dname in d.reads]
                add("The code", f"{name}: {dname}", f"{dname} holds {value}." + (f" It is used by {', '.join(users)}." if users else ""), None, None, {"title": dname, "text": "", "file": f, "start": start, "end": end})
            for cls in classes:
                add("The code", f"class {cls.name}", describe(cls, self.index), cls)
                for m in self.index.methods(cls):
                    add("The code", f"{cls.name}.{m.signature}", self.def_info(m)["text"], m)
            for fn in functions:
                add("The code", fn.signature, self.def_info(fn)["text"], fn)
        add("You're done", "Now explore on your own", "Use the app and watch the right side replay each action; pick an earlier action from the list above the steps to see it again. Type in the filter on the left to find anything. The Walkthrough button starts this again.", "middle")
        return t

    def _screen_widgets(self):
        """The widgets the window keeps (self.something), in the order it made them."""
        out = []
        for name, value in vars(self.app_window).items():
            if isinstance(value, QWidget) and value not in out:
                out.append(value)
        return out

    def start_tour_first_time(self):
        settings = QSettings("devview", os.path.basename(self.main_file))
        if not settings.value("toured", False, type=bool):
            settings.setValue("toured", True)
            QTimer.singleShot(400, lambda: self.start_tour(0))

    def start_tour(self, at=0):
        self.tour = self.build_tour()
        self.tour_section.blockSignals(True)
        self.tour_section.clear()
        sections = []
        for s in self.tour:
            if s["section"] not in sections:
                sections.append(s["section"])
        self.tour_section.addItems(sections)
        self.tour_section.blockSignals(False)
        self.voice_box.setEnabled(os.path.isdir(self.voice_dir))
        self.voice_box.setToolTip("Read each step aloud" if os.path.isdir(self.voice_dir) else "No voice yet: run the app with --render-walkthrough to make it (a local Kokoro voice)")
        self.tour_frame.show()
        self.go_tour(at)

    def tour_running(self):
        return self.tour_frame.isVisible() and bool(self.tour)

    def go_tour(self, at):
        if not self.tour:
            return
        self.tour_at = max(0, min(at, len(self.tour) - 1))
        s = self.tour[self.tour_at]
        self.tour_section.setCurrentText(s["section"])
        self.tour_progress.setText(f"step {self.tour_at + 1} of {len(self.tour)}")
        self.tour_title.setText(s["title"])
        self.tour_text.setText(s["text"])
        self.tour_back.setEnabled(self.tour_at > 0)
        self.tour_next.setEnabled(self.tour_at < len(self.tour) - 1)
        self.tour_show.setVisible(callable(s.get("show")))
        self._point_at(s.get("target"))
        target = s.get("target")
        if isinstance(target, Def):
            self.select_def(target)
            self.show_info(self.def_info(target), flash=False)
        elif callable(target) and not isinstance(target, QWidget):
            d = self.index.find(target)
            if d:
                self.select_def(d)
                self.show_info(self.def_info(d), flash=False)
        elif s.get("info"):
            self.show_info(s["info"], flash=False)
        self._speak(s)

    def _point_at(self, target):
        panes = {"left": self.left_pane, "middle": self.app_window, "right": self.right_pane}
        if isinstance(target, str) and target in panes:
            self.outline.around(panes[target])
        elif isinstance(target, QWidget):
            self.outline.around(target)
        else:
            self.outline.hide()

    def _tour_show(self):
        s = self.tour[self.tour_at]
        if callable(s.get("show")):
            s["show"]()

    def _jump_section(self, index):
        name = self.tour_section.itemText(index)
        for i, s in enumerate(self.tour):
            if s["section"] == name:
                return self.go_tour(i)

    def close_tour(self):
        self._stop_voice()
        self.tour_frame.hide()
        self.outline.hide()

    # the voice: one audio file per step, read aloud when Voice is on; then the next step comes by itself
    def _voice_file(self, s):
        if not os.path.isdir(self.voice_dir):
            return None
        key = voice_key(s)
        for name in os.listdir(self.voice_dir):
            if name.endswith(f"-{key}.wav"):
                return os.path.join(self.voice_dir, name)
        return None

    def _voice_toggled(self, on):
        if on:
            self._speak(self.tour[self.tour_at])
        else:
            self._stop_voice()

    def _speak(self, s):
        self._stop_voice()
        if not self.voice_box.isChecked():
            return
        path = self._voice_file(s)
        if not path:
            return
        try:
            from PyQt6.QtMultimedia import QAudioOutput, QMediaPlayer
        except ImportError:
            return
        if not hasattr(self, "player"):
            self.player = QMediaPlayer(self)
            self.audio = QAudioOutput(self)
            self.player.setAudioOutput(self.audio)
            self.player.mediaStatusChanged.connect(self._voice_status)
        self.player.setSource(QUrl.fromLocalFile(path))
        self.player.play()

    def _voice_status(self, status):
        from PyQt6.QtMultimedia import QMediaPlayer
        if status == QMediaPlayer.MediaStatus.EndOfMedia and self.voice_box.isChecked() and self.tour_running() and self.tour_at < len(self.tour) - 1:
            QTimer.singleShot(900, lambda: self.voice_box.isChecked() and self.go_tour(self.tour_at + 1))

    def _stop_voice(self):
        if hasattr(self, "player"):
            self.player.stop()

    def _stop_watching(self):
        app = QApplication.instance()
        if app is not None and self.filter is not None:
            app.removeEventFilter(self.filter)
            self.filter = None

    def closeEvent(self, e):
        self._stop_watching()
        self.popup.close()
        self._stop_voice()
        super().closeEvent(e)


def _state_of(value):
    """A widget's state in words (its text, what is ticked), or any other value as Python writes it."""
    if isinstance(value, (QLabel, QLineEdit)):
        return repr(value.text())
    if isinstance(value, QAbstractButton):
        state = f"“{value.text()}”" + ("" if value.isEnabled() else ", switched off")
        return state + (f", {'on' if value.isChecked() else 'off'}" if value.isCheckable() else "")
    if isinstance(value, QListWidget):
        rows = [value.item(i) for i in range(value.count())]
        ticked = [r.text().split("   ")[0] for r in rows if r.flags() & Qt.ItemFlag.ItemIsUserCheckable and r.checkState() == Qt.CheckState.Checked]
        return f"{len(rows)} rows" + (f"; ticked: {', '.join(ticked)}" if ticked else "") + (f"; first: {rows[0].text()[:40]!r}" if rows and not ticked else "")
    if isinstance(value, QWidget):
        return type(value).__name__
    return _short(value, 140)


class _HoverFilter(QObject):
    def __init__(self, hub):
        super().__init__()
        self.hub = hub

    def eventFilter(self, obj, event):
        if event.type() in (QEvent.Type.Enter, QEvent.Type.Leave) and isinstance(obj, QWidget):
            hub = self.hub
            if obj is not hub.outline and obj.window() is hub and hub.app_window.isAncestorOf(obj):
                if event.type() == QEvent.Type.Enter:
                    hub.hover(obj)
                else:
                    hub.hide_timer.start()
        return False


def _heading(text):
    label = QLabel(html.escape(text))
    label.setStyleSheet("font-weight: 600; font-size: 13px; padding: 2px 0 4px;")
    return label
