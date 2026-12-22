import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { createTempRepo } from './helpers/tempRepo';

interface FakeUri {
  scheme: string;
  fsPath: string;
  path: string;
  query: string;
  toString: () => string;
}

class Uri implements FakeUri {
  scheme: string;
  fsPath: string;
  path: string;
  query = '';

  constructor(scheme: string, fsPath: string) {
    this.scheme = scheme;
    this.fsPath = fsPath;
    this.path = fsPath;
  }

  static file(filePath: string): Uri {
    return new Uri('file', filePath);
  }

  static from(components: { scheme: string; path?: string; query?: string }): Uri {
    const uri = new Uri(components.scheme, components.path ?? '');
    uri.query = components.query ?? '';
    return uri;
  }

  toString(): string {
    return `${this.scheme}:${this.path}?${this.query}`;
  }
}

class TabInputText {
  constructor(readonly uri: FakeUri) {}
}

class TabInputWebview {
  constructor(readonly viewType: string) {}
}

class TabInputTextDiff {
  constructor(readonly original: FakeUri, readonly modified: FakeUri) {}
}

class Selection {
  active: { line: number; character: number };
  constructor(_startLine: number, _startChar: number, endLine: number, endChar: number) {
    this.active = { line: endLine, character: endChar };
  }
}

interface FakeEditor {
  document: { uri: FakeUri; lineCount: number };
  selection: { active: { line: number; character: number } };
  revealed: number[];
  revealRange: (range: unknown) => void;
}

interface FakeTab {
  label: string;
  input: unknown;
}

interface FakeStatusBarItem {
  name: string;
  text: string;
  tooltip: string;
  command: string | undefined;
  visible: boolean;
  disposed: boolean;
  show: () => void;
  hide: () => void;
  dispose: () => void;
}

interface Host {
  tab: FakeTab | undefined;
  editor: FakeEditor | undefined;
  contexts: Map<string, unknown>;
  commands: string[];
  shown: Array<{ uri: FakeUri; editor: FakeEditor }>;
  statusItems: FakeStatusBarItem[];
}

const host: Host = {
  tab: undefined,
  editor: undefined,
  contexts: new Map(),
  commands: [],
  shown: [],
  statusItems: [],
};
const tests = { notice: [] as string[], notify: [] as string[], warn: [] as string[], refreshed: 0 };

const resetHost = (): void => {
  host.tab = undefined;
  host.editor = undefined;
  host.contexts.clear();
  host.commands.length = 0;
  host.shown.length = 0;
  host.statusItems.length = 0;
  tests.notice.length = 0;
  tests.notify.length = 0;
  tests.warn.length = 0;
  tests.refreshed = 0;
};

const makeEditor = (uri: FakeUri, line: number, lineCount = 100): FakeEditor => ({
  document: { uri, lineCount },
  selection: { active: { line, character: 0 } },
  revealed: [],
  revealRange: () => undefined,
});

const stub = {
  Uri,
  TabInputText,
  TabInputTextDiff,
  TabInputWebview,
  Selection,
  Range: class {
    constructor(..._args: number[]) {}
  },
  TextEditorRevealType: { InCenterIfOutsideViewport: 2 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  commands: {
    executeCommand: async (command: string, ...args: unknown[]): Promise<unknown> => {
      if (command === 'setContext') {
        host.contexts.set(String(args[0]), args[1]);
      } else {
        host.commands.push(command);
      }
      return undefined;
    },
  },
  window: {
    get activeTextEditor() {
      return host.editor;
    },
    tabGroups: {
      get activeTabGroup() {
        return { activeTab: host.tab };
      },
    },
    showTextDocument: async (uri: FakeUri): Promise<FakeEditor> => {
      const content = fs.existsSync(uri.fsPath) ? fs.readFileSync(uri.fsPath, 'utf8') : '';
      const editor = makeEditor(uri, 0, content.split(/\r?\n/).length);
      host.shown.push({ uri, editor });
      return editor;
    },
    createStatusBarItem: (_alignment: number, _priority?: number): FakeStatusBarItem => {
      const item: FakeStatusBarItem = {
        name: '',
        text: '',
        tooltip: '',
        command: undefined,
        visible: false,
        disposed: false,
        show() {
          this.visible = true;
        },
        hide() {
          this.visible = false;
        },
        dispose() {
          this.disposed = true;
        },
      };
      host.statusItems.push(item);
      return item;
    },
  },
};

type Loader = { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
const loader = Module as unknown as Loader;
const loadModule = loader._load;

interface DiffActions {
  run(action: 'open' | 'accept' | 'reject' | 'unstage'): Promise<void>;
  sync(): Promise<void>;
  dispose(): void;
}

let loaded: { createDiffActions: (options: unknown) => DiffActions } | undefined;

const load = (): { createDiffActions: (options: unknown) => DiffActions } => {
  if (loaded !== undefined) {
    return loaded;
  }
  loader._load = function (request: string, parent: unknown, isMain: boolean): unknown {
    return request === 'vscode' ? stub : loadModule.call(this, request, parent, isMain);
  };
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    loaded = require('../src/views/diffActions') as typeof loaded;
  } finally {
    loader._load = loadModule;
  }
  return loaded as NonNullable<typeof loaded>;
};

const revisionUri = (repoPath: string, filePath: string, ref: string): Uri => {
  const file = Uri.file(path.join(repoPath, filePath));
  return Uri.from({
    scheme: 'git',
    path: file.path,
    query: JSON.stringify({ path: file.fsPath, ref }),
  });
};

const MISSING_KEYBINDINGS = path.join(
  os.tmpdir(),
  `githelm-missing-keybindings-${process.pid}.json`
);

const actions = (keybindingsPath?: string): DiffActions => {
  const { createDiffActions } = load();
  return createDiffActions({
    notice: (text: string) => tests.notice.push(text),
    notify: (text: string) => tests.notify.push(text),
    warn: (text: string) => tests.warn.push(text),
    refresh: () => {
      tests.refreshed += 1;
    },
    platform: 'win32',
    watchKeybindings: false,
    keybindingsPath: keybindingsPath ?? MISSING_KEYBINDINGS,
  });
};

const key = (name: string): unknown => host.contexts.get(name);

describe('the diff action buttons as the host drives them', () => {
  after(() => {
    loader._load = loadModule;
  });

  it('runs git.stageSelectedRanges from an unstaged diff', async () => {
    const repo = createTempRepo({ commits: [{ 'file.txt': 'a\nb\nc\n' }] });
    try {
      repo.write('file.txt', 'a\nB\nc\n');
      const left = revisionUri(repo.dir, 'file.txt', '');
      const right = Uri.file(path.join(repo.dir, 'file.txt'));
      resetHost();
      host.tab = { label: 'file.txt (Working Tree)', input: new TabInputTextDiff(left, right) };
      host.editor = makeEditor(right, 1);
      const act = actions();
      await act.sync();
      assert.equal(key('githelm.diffOpen'), true);
      assert.equal(key('githelm.diffAccept'), true);
      assert.equal(key('githelm.diffRevert'), true);
      assert.equal(key('githelm.diffUnstage'), false);

      await act.run('accept');

      assert.deepEqual(host.commands, ['git.stageSelectedRanges']);
      assert.equal(tests.refreshed, 1);
      assert.equal(repo.readIndex('file.txt'), 'a\nb\nc\n', 'the extension does not stage the hunk itself');
    } finally {
      repo.dispose();
    }
  });

  it('runs git.revertSelectedRanges from an unstaged diff', async () => {
    const repo = createTempRepo({ commits: [{ 'file.txt': 'a\nb\nc\n' }] });
    try {
      repo.write('file.txt', 'a\nB\nc\n');
      const left = revisionUri(repo.dir, 'file.txt', '');
      const right = Uri.file(path.join(repo.dir, 'file.txt'));
      resetHost();
      host.tab = { label: 'file.txt (Working Tree)', input: new TabInputTextDiff(left, right) };
      host.editor = makeEditor(right, 1);
      const act = actions();

      await act.run('reject');

      assert.deepEqual(host.commands, ['git.revertSelectedRanges']);
      assert.equal(repo.read('file.txt'), 'a\nB\nc\n', 'the extension does not revert the hunk itself');
      assert.equal(tests.refreshed, 1);
    } finally {
      repo.dispose();
    }
  });

  it('shows unstage only on a staged diff and runs git.unstageSelectedRanges', async () => {
    const repo = createTempRepo({ commits: [{ 'file.txt': 'a\nb\nc\n' }] });
    try {
      repo.write('file.txt', 'a\nB\nc\n');
      repo.git('add', 'file.txt');
      const left = revisionUri(repo.dir, 'file.txt', 'HEAD');
      const right = revisionUri(repo.dir, 'file.txt', '');
      resetHost();
      host.tab = { label: 'file.txt (Index)', input: new TabInputTextDiff(left, right) };
      host.editor = makeEditor(right, 1);
      const act = actions();
      await act.sync();
      assert.equal(key('githelm.diffOpen'), true);
      assert.equal(key('githelm.diffAccept'), false);
      assert.equal(key('githelm.diffRevert'), false);
      assert.equal(key('githelm.diffUnstage'), true);

      await act.run('unstage');

      assert.deepEqual(host.commands, ['git.unstageSelectedRanges']);
      assert.equal(repo.readIndex('file.txt'), 'a\nB\nc\n', 'the extension does not unstage the hunk itself');
    } finally {
      repo.dispose();
    }
  });

  it('works on the built-in git working-tree diff whose original side uses the ~ ref', async () => {
    const repo = createTempRepo({ commits: [{ 'file.txt': 'a\nb\nc\n' }] });
    try {
      repo.write('file.txt', 'a\nB\nc\n');
      const left = revisionUri(repo.dir, 'file.txt', '~');
      const right = Uri.file(path.join(repo.dir, 'file.txt'));
      resetHost();
      host.tab = { label: 'file.txt (Working Tree)', input: new TabInputTextDiff(left, right) };
      host.editor = makeEditor(right, 1);
      const act = actions();
      await act.sync();
      assert.equal(key('githelm.diffOpen'), true);
      assert.equal(key('githelm.diffAccept'), true);
      assert.equal(key('githelm.diffRevert'), true);

      await act.run('accept');

      assert.deepEqual(host.commands, ['git.stageSelectedRanges']);
    } finally {
      repo.dispose();
    }
  });

  it('opens the working-tree file at the line a cursor on an old revision maps to', async () => {
    const repo = createTempRepo({ commits: [{ 'file.txt': 'one\ntwo\nthree\nfour\n' }] });
    try {
      repo.write('file.txt', 'new\none\ntwo\nthree\nfour\n');
      const old = revisionUri(repo.dir, 'file.txt', 'HEAD');
      const right = Uri.file(path.join(repo.dir, 'file.txt'));
      resetHost();
      host.tab = { label: 'file.txt (HEAD) ↔ file.txt', input: new TabInputTextDiff(old, right) };
      host.editor = makeEditor(old, 1); // old line 2 ("two")
      const act = actions();

      await act.run('open');

      assert.equal(host.shown.length, 1);
      const shown = host.shown[0];
      assert.equal(shown.uri.scheme, 'file');
      assert.equal(shown.uri.fsPath, path.join(repo.dir, 'file.txt'));
      assert.equal(shown.editor.selection.active.line, 2, 'old line 2 is new line 3 after the insertion');
    } finally {
      repo.dispose();
    }
  });

  it('maps a cursor on the ~ original side to the working-tree line too', async () => {
    const repo = createTempRepo({ commits: [{ 'file.txt': 'one\ntwo\nthree\nfour\n' }] });
    try {
      repo.write('file.txt', 'new\none\ntwo\nthree\nfour\n');
      const original = revisionUri(repo.dir, 'file.txt', '~');
      const right = Uri.file(path.join(repo.dir, 'file.txt'));
      resetHost();
      host.tab = { label: 'file.txt (Working Tree)', input: new TabInputTextDiff(original, right) };
      host.editor = makeEditor(original, 1); // old line 2 ("two")
      const act = actions();

      await act.run('open');

      assert.equal(host.shown.length, 1);
      assert.equal(host.shown[0].editor.selection.active.line, 2);
    } finally {
      repo.dispose();
    }
  });

  it('shows the current keybinding in the status bar and follows keybindings.json overrides', async () => {
    const repo = createTempRepo({ commits: [{ 'file.txt': 'a\nb\nc\n' }] });
    const keybindingsPath = path.join(
      os.tmpdir(),
      `githelm-keybindings-${process.pid}-${Date.now()}.json`
    );
    try {
      repo.write('file.txt', 'a\nB\nc\n');
      const left = revisionUri(repo.dir, 'file.txt', '');
      const right = Uri.file(path.join(repo.dir, 'file.txt'));
      resetHost();
      host.tab = { label: 'file.txt (Working Tree)', input: new TabInputTextDiff(left, right) };
      host.editor = makeEditor(right, 1);
      const act = actions(keybindingsPath);
      await act.sync();

      const itemFor = (command: string): FakeStatusBarItem => {
        const item = host.statusItems.find((candidate) => candidate.command === command);
        assert.ok(item, `no status bar hint for ${command}`);
        return item;
      };
      const accept = itemFor('githelm.diff.accept');
      const revert = itemFor('githelm.diff.reject');
      const unstage = itemFor('githelm.diff.unstage');
      assert.equal(accept.visible, true);
      assert.match(accept.text, /Stage Selected Ranges \(Ctrl\+K Ctrl\+Alt\+S\)/);
      assert.equal(revert.visible, true);
      assert.match(revert.text, /Revert Selected Ranges \(Ctrl\+K Ctrl\+R\)/);
      assert.equal(unstage.visible, false);

      fs.writeFileSync(
        keybindingsPath,
        `[
          // custom stage shortcut
          { "key": "ctrl+alt+u", "command": "git.stageSelectedRanges" },
          { "key": "ctrl+k ctrl+r", "command": "-git.revertSelectedRanges" },
        ]`,
        'utf8'
      );
      await act.sync();

      assert.match(accept.text, /Stage Selected Ranges \(Ctrl\+Alt\+U\)/);
      assert.ok(!accept.text.includes('Ctrl+K Ctrl+Alt+S'));
      assert.match(revert.text, /Revert Selected Ranges/);
      assert.ok(!revert.text.includes('Ctrl+K Ctrl+R'), 'the removed default is not shown');
      act.dispose();
    } finally {
      fs.rmSync(keybindingsPath, { force: true });
      repo.dispose();
    }
  });

  it('shows the unstage keybinding for a staged diff', async () => {
    const repo = createTempRepo({ commits: [{ 'file.txt': 'a\nb\nc\n' }] });
    try {
      repo.write('file.txt', 'a\nB\nc\n');
      repo.git('add', 'file.txt');
      const left = revisionUri(repo.dir, 'file.txt', 'HEAD');
      const right = revisionUri(repo.dir, 'file.txt', '');
      resetHost();
      host.tab = { label: 'file.txt (Index)', input: new TabInputTextDiff(left, right) };
      host.editor = makeEditor(right, 1);
      const act = actions();
      await act.sync();

      const visible = host.statusItems.filter((item) => item.visible);
      assert.equal(visible.length, 1);
      assert.equal(visible[0].command, 'githelm.diff.unstage');
      assert.match(visible[0].text, /Unstage Selected Ranges \(Ctrl\+K Ctrl\+N\)/);
      act.dispose();
    } finally {
      repo.dispose();
    }
  });

  it('hides stage/revert/unstage on a commit diff but keeps open', async () => {
    const repo = createTempRepo({ commits: [{ 'file.txt': 'one\n' }, { 'file.txt': 'two\n' }] });
    try {
      const sha = repo.git('rev-parse', 'HEAD').trim();
      const parent = repo.git('rev-parse', 'HEAD^').trim();
      const left = revisionUri(repo.dir, 'file.txt', parent);
      const right = revisionUri(repo.dir, 'file.txt', sha);
      resetHost();
      host.tab = { label: 'file.txt (parent) ↔ file.txt (HEAD)', input: new TabInputTextDiff(left, right) };
      host.editor = makeEditor(right, 0);
      const act = actions();
      await act.sync();
      assert.equal(key('githelm.diffOpen'), true);
      assert.equal(key('githelm.diffAccept'), false);
      assert.equal(key('githelm.diffRevert'), false);
      assert.equal(key('githelm.diffUnstage'), false);
    } finally {
      repo.dispose();
    }
  });

  it('hides stage/revert/unstage on a conflict stage diff but keeps open', async () => {
    const repo = createTempRepo({ commits: [{ 'file.txt': 'one\n' }] });
    try {
      const left = revisionUri(repo.dir, 'file.txt', ':1');
      const right = Uri.file(path.join(repo.dir, 'file.txt'));
      resetHost();
      host.tab = { label: 'file.txt (base) ↔ file.txt', input: new TabInputTextDiff(left, right) };
      host.editor = makeEditor(right, 0);
      const act = actions();
      await act.sync();
      assert.equal(key('githelm.diffOpen'), true);
      assert.equal(key('githelm.diffAccept'), false);
      assert.equal(key('githelm.diffRevert'), false);
      assert.equal(key('githelm.diffUnstage'), false);
    } finally {
      repo.dispose();
    }
  });
});
