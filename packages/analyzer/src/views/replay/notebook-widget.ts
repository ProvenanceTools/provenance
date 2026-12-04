/**
 * notebook-widget.ts — the JupyterLab half of the notebook replay (request 5).
 *
 * Loaded only through `NotebookMount`'s dynamic import, so JupyterLab and its
 * stylesheets are a separate chunk fetched the first time a notebook is
 * replayed, the way Monaco is for other files.
 *
 * It mounts JupyterLab's own read-only notebook widget (no server, no kernel)
 * and draws one `NotebookFrame` at a time: cell sources, per-cell highlighting
 * language, paste / external-change marks, the student's caret, and the
 * prompt of each code cell's latest recorded run. Every decision about WHAT
 * to draw is made by the pure `notebookFrame` in `notebook-replay.ts`.
 */

import { Widget } from '@lumino/widgets';
import { NotebookModel, NotebookPanel, StaticNotebook } from '@jupyterlab/notebook';
import { RenderMimeRegistry, standardRendererFactories } from '@jupyterlab/rendermime';
import { MarkdownCell, type Cell } from '@jupyterlab/cells';
import {
  CodeMirrorEditorFactory,
  CodeMirrorMimeTypeService,
  EditorExtensionRegistry,
  EditorLanguageRegistry,
  EditorThemeRegistry,
  ybinding,
  type CodeMirrorEditor,
} from '@jupyterlab/codemirror';
import {
  Decoration,
  EditorView,
  WidgetType,
  hoverTooltip,
  type DecorationSet,
} from '@codemirror/view';
import { StateEffect, StateField, type Text } from '@codemirror/state';
import { marked } from 'marked';
import '@jupyterlab/theme-light-extension/style/variables.css';
import '@jupyterlab/theme-light-extension/style/theme.css';
import '@jupyterlab/notebook/style/index.css';
import {
  describeRun,
  type CellFrame,
  type CellPos,
  type NotebookFrame,
} from './notebook-replay.js';

/** Attribution text for a position in a cell, or null for no tooltip. */
export type NotebookHover = (cellIndex: number, pos: CellPos) => string | null;

// ---------------------------------------------------------------------------
// Overlays: one state field per cell editor, replaced wholesale each frame
// ---------------------------------------------------------------------------

const setOverlay = StateEffect.define<DecorationSet>();

const overlayField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setOverlay)) return effect.value;
    return value.map(tr.changes);
  },
  provide: (field) => EditorView.decorations.from(field),
});

class CaretWidget extends WidgetType {
  override eq(): boolean {
    return true;
  }
  toDOM(): HTMLElement {
    const el = document.createElement('span');
    el.className = 'replay-cursor-caret';
    el.setAttribute('aria-hidden', 'true');
    return el;
  }
}

const MARK_CLASS: Record<CellFrame['marks'][number]['kind'], string> = {
  paste: 'replay-paste-region',
  external_change: 'replay-external-region',
};

function offsetIn(doc: Text, pos: CellPos): number {
  if (pos.line + 1 > doc.lines) return doc.length;
  const line = doc.line(pos.line + 1);
  return Math.min(line.from + pos.ch, line.to);
}

function overlayFor(doc: Text, cell: CellFrame): DecorationSet {
  const ranges = [];
  for (const mark of cell.marks) {
    const from = offsetIn(doc, mark.from);
    const to = offsetIn(doc, mark.to);
    if (from < to) ranges.push(Decoration.mark({ class: MARK_CLASS[mark.kind] }).range(from, to));
  }
  if (cell.selection !== null) {
    const from = offsetIn(doc, cell.selection.from);
    const to = offsetIn(doc, cell.selection.to);
    if (from < to)
      ranges.push(Decoration.mark({ class: 'replay-cursor-selection' }).range(from, to));
  }
  if (cell.caret !== null) {
    ranges.push(
      Decoration.widget({ widget: new CaretWidget(), side: 1 }).range(offsetIn(doc, cell.caret)),
    );
  }
  return Decoration.set(ranges, true);
}

// ---------------------------------------------------------------------------
// The widget
// ---------------------------------------------------------------------------

type Services = {
  editorFactory: CodeMirrorEditorFactory;
  mimeTypes: CodeMirrorMimeTypeService;
  rendermime: RenderMimeRegistry;
};

let services: Services | null = null;

function getServices(): Services {
  if (services !== null) return services;
  const languages = new EditorLanguageRegistry();
  for (const l of EditorLanguageRegistry.getDefaultLanguages()) languages.addLanguage(l);
  // Without the theme registry the default extensions have no highlight style.
  const themes = new EditorThemeRegistry();
  for (const t of EditorThemeRegistry.getDefaultThemes()) themes.addTheme(t);
  const extensions = new EditorExtensionRegistry();
  for (const e of EditorExtensionRegistry.getDefaultExtensions({ themes })) {
    extensions.addExtension(e);
  }
  // Keeps each editor's text in step with its cell model's shared source.
  extensions.addExtension({
    name: 'binding',
    factory: ({ model }) =>
      EditorExtensionRegistry.createImmutableExtension(
        // `ysource` is the Y.Text behind a YCodeCell/YMarkdownCell; JupyterLab's
        // own notebook plugin reads it the same way, through an untyped field.
        ybinding({ ytext: (model.sharedModel as unknown as { ysource: never }).ysource }),
      ),
  });
  services = {
    editorFactory: new CodeMirrorEditorFactory({ extensions, languages }),
    mimeTypes: new CodeMirrorMimeTypeService(languages),
    rendermime: new RenderMimeRegistry({
      initialFactories: standardRendererFactories,
      markdownParser: { render: async (source: string) => marked.parse(source) },
    }),
  };
  return services;
}

export class NotebookReplayWidget {
  private readonly notebook: StaticNotebook;
  private readonly prepared = new WeakSet<CodeMirrorEditor>();
  private shape = '';
  private frame: NotebookFrame | null = null;
  private lastCaretKey = '';
  private disposed = false;

  constructor(
    private readonly host: HTMLElement,
    private readonly hover: NotebookHover,
    private follow: boolean,
  ) {
    const s = getServices();
    this.notebook = new StaticNotebook({
      rendermime: s.rendermime,
      contentFactory: new NotebookPanel.ContentFactory({
        editorFactory: s.editorFactory.newInlineEditor,
      }),
      mimeTypeService: s.mimeTypes,
      notebookConfig: { ...StaticNotebook.defaultNotebookConfig, windowingMode: 'none' },
    });
    this.notebook.addClass('replay-notebook');
    Widget.attach(this.notebook, host);
  }

  setFollow(follow: boolean): void {
    this.follow = follow;
  }

  /** Draw one frame. Cheap when only sources and overlays change. */
  render(frame: NotebookFrame): void {
    if (this.disposed) return;
    this.frame = frame;
    const shape = frame.cells.map((c) => `${c.cellType}:${c.id}`).join('\n');
    if (shape !== this.shape) {
      this.shape = shape;
      this.rebuild(frame);
    }
    frame.cells.forEach((cellFrame, i) => {
      const cell = this.notebook.widgets[i];
      if (cell !== undefined) this.paintCell(cell, cellFrame);
    });
    this.followCaret(frame);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const model = this.notebook.model;
    this.notebook.dispose();
    model?.dispose();
  }

  /** A new model when cells are added, removed, reordered or retyped. */
  private rebuild(frame: NotebookFrame): void {
    const old = this.notebook.model;
    const model = new NotebookModel();
    model.sharedModel.fromJSON({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: frame.cells.map((c) =>
        c.cellType === 'code'
          ? {
              id: c.id,
              cell_type: 'code',
              source: c.source,
              metadata: {},
              outputs: [],
              execution_count: null,
            }
          : { id: c.id, cell_type: c.cellType, source: c.source, metadata: {} },
      ),
    });
    this.notebook.model = model;
    old?.dispose();
    for (const cell of this.notebook.widgets) {
      cell.readOnly = true;
      // Editors may be created after the cell is attached; paint them then.
      void cell.ready.then(() => {
        if (this.disposed || this.frame === null) return;
        const i = this.notebook.widgets.indexOf(cell);
        const cellFrame = this.frame.cells[i];
        if (cellFrame !== undefined) this.paintCell(cell, cellFrame);
      });
    }
  }

  private paintCell(cell: Cell, f: CellFrame): void {
    const shared = cell.model.sharedModel;
    if (shared.getSource() !== f.source) shared.setSource(f.source);

    if (f.cellType === 'code') {
      const s = getServices();
      const mime =
        f.language.by === 'filename'
          ? s.mimeTypes.getMimeTypeByFilePath(f.language.value)
          : s.mimeTypes.getMimeTypeByLanguage({ name: f.language.value });
      if (cell.model.mimeType !== mime) cell.model.mimeType = mime;
      this.paintRun(cell, f);
    }

    // A rendered markdown cell hides its text, so show the source while it
    // holds something to point at.
    if (cell instanceof MarkdownCell) {
      const showSource = f.marks.length > 0 || f.caret !== null;
      if (cell.rendered === showSource) cell.rendered = !showSource;
    }

    const editor = cell.editor as CodeMirrorEditor | null;
    if (editor === null) return;
    if (!this.prepared.has(editor)) {
      this.prepared.add(editor);
      editor.injectExtension([overlayField, this.hoverExtension(cell)]);
    }
    const view = editor.editor;
    view.dispatch({ effects: setOverlay.of(overlayFor(view.state.doc, f)) });
  }

  private paintRun(cell: Cell, f: CellFrame): void {
    const run = f.run;
    cell.setPrompt(
      run === null || run.executionCount === null
        ? run === null
          ? ''
          : '*'
        : String(run.executionCount),
    );
    cell.toggleClass('replay-run-error', run?.status === 'error');
    cell.toggleClass('replay-run-aborted', run?.status === 'aborted');
    cell.toggleClass('replay-run-stale', f.stale);
    const prompt = cell.promptNode;
    if (prompt === null) return;
    if (run === null) prompt.removeAttribute('title');
    else prompt.title = describeRun(run, f.stale);
  }

  private hoverExtension(cell: Cell) {
    return hoverTooltip((view, pos) => {
      const i = this.notebook.widgets.indexOf(cell);
      if (i < 0) return null;
      const line = view.state.doc.lineAt(pos);
      const text = this.hover(i, { line: line.number - 1, ch: pos - line.from });
      if (text === null) return null;
      return {
        pos,
        create: () => {
          const dom = document.createElement('div');
          dom.className = 'replay-notebook-hover';
          dom.textContent = text;
          return { dom };
        },
      };
    });
  }

  /** Keep the caret in view while it moves, as `FollowCursor` does for Monaco. */
  private followCaret(frame: NotebookFrame): void {
    if (!this.follow || frame.caretCell === null) return;
    const caret = frame.cells[frame.caretCell]?.caret;
    const key = `${frame.caretCell}:${caret?.line}:${caret?.ch}`;
    if (key === this.lastCaretKey) return;
    this.lastCaretKey = key;
    requestAnimationFrame(() => {
      if (this.disposed) return;
      this.host
        .querySelector('.replay-cursor-caret')
        ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
  }
}
