import assert from 'node:assert/strict';
import Module from 'node:module';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { createTempRepo } from './helpers/tempRepo';

class Uri {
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
  toString(): string {
    return `${this.scheme}:${this.path}`;
  }
}

class EventEmitter {
  event = () => ({ dispose: () => undefined });
  fire(): void {}
  dispose(): void {}
}

class MarkdownString {
  value = '';
  isTrusted: unknown;
  appendMarkdown(text: string): this {
    this.value += text;
    return this;
  }
  appendText(text: string): this {
    this.value += text;
    return this;
  }
}

class InlayHintLabelPart {
  command: { title: string; command: string; arguments?: unknown[] } | undefined;
  tooltip: MarkdownString | undefined;
  constructor(readonly value: string) {}
}

class InlayHint {
  paddingLeft: boolean | undefined;
  constructor(
    readonly position: { line: number; character: number },
    readonly label: string | InlayHintLabelPart[]
  ) {}
}

interface FakePosition {
  line: number;
  character: number;
}

interface FakeRange {
  start: FakePosition;
  end: FakePosition;
}

interface FakeDocument {
  uri: Uri;
  version: number;
  lineCount: number;
  lineAt: (line: number) => { range: FakeRange };
}

interface FakeEditor {
  document: FakeDocument;
  selection: { active: { line: number; character: number } };
}

const host: { active: FakeEditor | undefined } = { active: undefined };

const makeEditor = (uri: Uri, line = 0, lineCount = 3): FakeEditor => ({
  document: {
    uri,
    version: 1,
    lineCount,
    lineAt: (at: number) => ({
      range: {
        start: { line: at, character: 0 },
        end: { line: at, character: 4 },
      },
    }),
  },
  selection: { active: { line, character: 0 } },
});

const stub = {
  Uri,
  EventEmitter,
  InlayHint,
  InlayHintLabelPart,
  MarkdownString,
  languages: {
    registerInlayHintsProvider: () => ({ dispose: () => undefined }),
  },
  window: {
    get activeTextEditor() {
      return host.active;
    },
  },
};

type Loader = { _load: (request: string, parent: unknown, isMain: boolean) => unknown };
const loader = Module as unknown as Loader;
const loadModule = loader._load;

interface CurrentLineBlame {
  provideInlayHints(
    document: FakeDocument,
    range: FakeRange,
    token: { isCancellationRequested: boolean }
  ): Promise<InlayHint[]>;
  dispose(): void;
}

let loaded: { CurrentLineBlame: new () => CurrentLineBlame } | undefined;

const load = (): { CurrentLineBlame: new () => CurrentLineBlame } => {
  if (loaded !== undefined) {
    return loaded;
  }
  loader._load = function (request: string, parent: unknown, isMain: boolean): unknown {
    return request === 'vscode' ? stub : loadModule.call(this, request, parent, isMain);
  };
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    loaded = require('../src/views/currentLineBlame') as typeof loaded;
  } finally {
    loader._load = loadModule;
  }
  return loaded as NonNullable<typeof loaded>;
};

const rangeAround = (line: number): FakeRange => ({
  start: { line: Math.max(0, line - 2), character: 0 },
  end: { line: line + 2, character: 0 },
});
const token = { isCancellationRequested: false };

describe('the current-line blame hint', () => {
  after(() => {
    loader._load = loadModule;
  });

  it('offers a ctrl+clickable commit link on the cursor line', async () => {
    const repo = createTempRepo({ commits: [{ 'file.txt': 'one\ntwo\n' }] });
    try {
      const sha = repo.git('rev-parse', 'HEAD').trim();
      host.active = makeEditor(Uri.file(path.join(repo.dir, 'file.txt')), 1);
      const { CurrentLineBlame } = load();
      const blame = new CurrentLineBlame();

      const hints = await blame.provideInlayHints(host.active.document, rangeAround(1), token);

      assert.equal(hints.length, 1);
      assert.deepEqual(hints[0].position, { line: 1, character: 4 });
      assert.equal(hints[0].paddingLeft, true);
      const part = (hints[0].label as InlayHintLabelPart[])[0];
      assert.match(part.value, new RegExp(`^${sha.slice(0, 8)} · Test ·`));
      assert.match(part.value, /commit$/);
      assert.equal(part.command?.command, 'githelm.commit.graph');
      const args = part.command?.arguments ?? [];
      assert.equal(path.normalize(String(args[0])), path.normalize(repo.dir));
      assert.equal(args[1], sha);
      const tooltip = part.tooltip?.value ?? '';
      assert.match(tooltip, /\$\(account\)/);
      assert.match(tooltip, /Test/);
      assert.match(tooltip, /\$\(history\)/);
      assert.match(tooltip, /commit/);
      assert.match(tooltip, /command:githelm\.commit\.graph/);
      assert.match(tooltip, /command:githelm\.commit\.copyHash/);
      assert.match(tooltip, /1 file changed/);
      assert.match(tooltip, /2 insertions\(\+\)/);
      blame.dispose();
    } finally {
      repo.dispose();
    }
  });

  it('does not add a link to a line that is not committed yet', async () => {
    const repo = createTempRepo({ commits: [{ 'file.txt': 'one\ntwo\n' }] });
    try {
      repo.write('file.txt', 'one\ntwo changed\n');
      host.active = makeEditor(Uri.file(path.join(repo.dir, 'file.txt')), 1);
      const { CurrentLineBlame } = load();
      const blame = new CurrentLineBlame();
      const hints = await blame.provideInlayHints(host.active.document, rangeAround(1), token);
      const part = (hints[0].label as InlayHintLabelPart[])[0];
      assert.equal(part.value, '— · не в коммите');
      assert.equal(part.command, undefined);
      blame.dispose();
    } finally {
      repo.dispose();
    }
  });

  it('leaves other documents and virtual documents alone', async () => {
    const repo = createTempRepo({ commits: [{ 'file.txt': 'one\n' }] });
    try {
      const active = makeEditor(Uri.file(path.join(repo.dir, 'file.txt')), 0);
      host.active = active;
      const { CurrentLineBlame } = load();
      const blame = new CurrentLineBlame();
      assert.deepEqual(
        await blame.provideInlayHints(makeEditor(Uri.file(path.join(repo.dir, 'file.txt')), 0).document, rangeAround(0), token),
        [],
        'a split that is not the active editor gets no hint'
      );
      const virtual = makeEditor(new Uri('githelm', '/file/blame/x'), 0);
      host.active = virtual;
      assert.deepEqual(await blame.provideInlayHints(virtual.document, rangeAround(0), token), []);
      blame.dispose();
    } finally {
      repo.dispose();
    }
  });
});
