import path from 'node:path';
import * as vscode from 'vscode';
import {
  localeTimestamp,
  readCommitMeta,
  readCommitStat,
  relativeAge,
  type CommitMeta,
  type CommitStat,
} from '../git/commitView';
import { fileLineBlame, formatLineBlame, repoRelativePath, type LineBlame } from '../git/fileHistory';
import { listRemotes } from '../git/remotes';
import { findRepoRoot } from '../git/repo';
import { parseForgeRemote, type ForgeRemote } from '../forge/remote';
import { t } from '../i18n';

/** Wait for the cursor to settle before asking git about the new line. */
const DEBOUNCE_MS = 140;
const CACHE_LIMIT = 300;

/**
 * The quiet commit note at the end of the line the cursor is on.
 *
 * It is an inlay hint so the editor draws it as secondary text after the line — not a
 * hover popup — and so ctrl+click can follow it: the label part carries the command that
 * opens the commit in the history graph. Only the active editor's cursor line has a hint;
 * other visible editors get none.
 */
export class CurrentLineBlame implements vscode.Disposable, vscode.InlayHintsProvider {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeInlayHints = this.emitter.event;
  private readonly registration: vscode.Disposable;
  private timer: NodeJS.Timeout | undefined;
  private readonly cache = new Map<string, LineBlame | undefined>();
  private readonly commitCache = new Map<
    string,
    { meta?: CommitMeta; stat?: CommitStat }
  >();
  private readonly remoteCache = new Map<string, ForgeRemote | undefined>();

  constructor() {
    this.registration = vscode.languages.registerInlayHintsProvider({ scheme: 'file' }, this);
  }

  /** Coalesces selection and editor changes into one refresh. */
  schedule(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.refresh();
    }, DEBOUNCE_MS);
  }

  invalidate(): void {
    this.cache.clear();
    this.commitCache.clear();
    this.remoteCache.clear();
  }

  /** Asks the editor to pull inlay hints again. */
  refresh(): void {
    this.emitter.fire();
  }

  async provideInlayHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    token: vscode.CancellationToken
  ): Promise<vscode.InlayHint[]> {
    const editor = vscode.window.activeTextEditor;
    if (
      editor === undefined ||
      editor.document !== document ||
      document.uri.scheme !== 'file'
    ) {
      return [];
    }

    const line = editor.selection.active.line;
    if (line < range.start.line || line > range.end.line || line >= document.lineCount) {
      return [];
    }

    const filePath = document.uri.fsPath;
    const repo = await findRepoRoot(path.dirname(filePath));
    if (token?.isCancellationRequested || vscode.window.activeTextEditor !== editor || repo === undefined) {
      return [];
    }

    const lineNumber = line + 1;
    const relativePath = repoRelativePath(repo, filePath);
    const key = `${document.uri.toString()}\u0000${document.version}\u0000${lineNumber}`;
    let blame: LineBlame | undefined;
    if (this.cache.has(key)) {
      blame = this.cache.get(key);
    } else {
      try {
        blame = await fileLineBlame(repo, relativePath, lineNumber);
      } catch {
        blame = undefined;
      }
      this.cache.set(key, blame);
      while (this.cache.size > CACHE_LIMIT) {
        const oldest = this.cache.keys().next();
        if (oldest.done === true) {
          break;
        }
        this.cache.delete(oldest.value);
      }
    }
    if (token?.isCancellationRequested || vscode.window.activeTextEditor !== editor) {
      return [];
    }
    if (blame === undefined) {
      return [];
    }
    const text = formatLineBlame(blame);
    if (text.length === 0) {
      return [];
    }

    const part = new vscode.InlayHintLabelPart(text);
    if (!blame.uncommitted && blame.sha.length > 0) {
      part.command = {
        title: 'Open Commit in History',
        command: 'githelm.commit.graph',
        arguments: [repo, blame.sha],
      };
      const card = await this.cardFor(repo, blame.sha);
      part.tooltip = this.hover(card.meta, card.stat, await this.remoteFor(repo), repo, blame);
    }
    const hint = new vscode.InlayHint(document.lineAt(line).range.end, [part]);
    hint.paddingLeft = true;
    return [hint];
  }

  private async cardFor(repo: string, sha: string): Promise<{ meta?: CommitMeta; stat?: CommitStat }> {
    const key = `${repo}\u0000${sha}`;
    if (this.commitCache.has(key)) {
      return this.commitCache.get(key) ?? {};
    }
    const [meta, stat] = await Promise.all([
      readCommitMeta(repo, sha).catch(() => undefined),
      readCommitStat(repo, sha).catch(() => undefined),
    ]);
    const card: { meta?: CommitMeta; stat?: CommitStat } = {
      ...(meta === undefined ? {} : { meta }),
      ...(stat === undefined ? {} : { stat }),
    };
    this.commitCache.set(key, card);
    while (this.commitCache.size > 100) {
      const oldest = this.commitCache.keys().next();
      if (oldest.done === true) {
        break;
      }
      this.commitCache.delete(oldest.value);
    }
    return card;
  }

  private async remoteFor(repo: string): Promise<ForgeRemote | undefined> {
    if (this.remoteCache.has(repo)) {
      return this.remoteCache.get(repo);
    }
    let remote: ForgeRemote | undefined;
    try {
      const remotes = await listRemotes(repo);
      const origin = remotes.find((entry) => entry.name === 'origin') ?? remotes[0];
      remote = origin === undefined ? undefined : parseForgeRemote(origin.url);
    } catch {
      remote = undefined;
    }
    this.remoteCache.set(repo, remote);
    return remote;
  }

  /**
   * The hover card the built-in git blame shows: author and date, the full commit message,
   * change counts and action links for the graph, copying the hash and opening the commit
   * on the forge when one is known.
   */
  private hover(
    meta: CommitMeta | undefined,
    stat: CommitStat | undefined,
    remote: ForgeRemote | undefined,
    repo: string,
    line: LineBlame
  ): vscode.MarkdownString {
    const markdown = new vscode.MarkdownString(undefined, true);
    markdown.supportHtml = true;
    markdown.isTrusted = { enabledCommands: ['githelm.commit.graph', 'githelm.commit.copyHash'] };
    const locale = (vscode.env as { language?: string } | undefined)?.language;
    const author = meta?.author || line.author;
    const email = meta?.email || line.authorEmail;
    if (author.length > 0) {
      markdown.appendMarkdown('$(account) ');
      if (email.length > 0) {
        markdown.appendMarkdown('[**');
        markdown.appendText(author);
        markdown.appendMarkdown('**](mailto:');
        markdown.appendText(email);
        markdown.appendMarkdown(')');
      } else {
        markdown.appendMarkdown('**');
        markdown.appendText(author);
        markdown.appendMarkdown('**');
      }
    }
    const age = relativeAge(line.authorTimestamp, Date.now(), locale);
    const absolute = localeTimestamp(line.authorTimestamp, locale) || meta?.date || line.date;
    if (age.length > 0 || absolute.length > 0) {
      markdown.appendMarkdown(`${author.length > 0 ? ', ' : ''}$(history) `);
      if (age.length > 0) {
        markdown.appendText(age);
      }
      if (absolute.length > 0) {
        if (age.length > 0) {
          markdown.appendMarkdown(' (');
          markdown.appendText(absolute);
          markdown.appendMarkdown(')');
        } else {
          markdown.appendText(absolute);
        }
      }
    }
    markdown.appendMarkdown('\n\n');
    const message =
      meta === undefined ? line.summary : [meta.subject, meta.body].filter((part) => part.length > 0).join('\n\n');
    if (message.length > 0) {
      markdown.appendText(message);
      markdown.appendMarkdown('\n\n---\n\n');
    }
    if (stat !== undefined && stat.files > 0) {
      const files =
        stat.files === 1 ? t('blame.stat.files.one', { count: stat.files }) : t('blame.stat.files.other', { count: stat.files });
      markdown.appendMarkdown(`<span>${files}</span>`);
      if (stat.insertions > 0) {
        const insertions =
          stat.insertions === 1
            ? t('blame.stat.insertions.one', { count: stat.insertions })
            : t('blame.stat.insertions.other', { count: stat.insertions });
        markdown.appendMarkdown(
          `,&nbsp;<span style="color:var(--vscode-scmGraph-historyItemHoverAdditionsForeground);">${insertions}</span>`
        );
      }
      if (stat.deletions > 0) {
        const deletions =
          stat.deletions === 1
            ? t('blame.stat.deletions.one', { count: stat.deletions })
            : t('blame.stat.deletions.other', { count: stat.deletions });
        markdown.appendMarkdown(
          `,&nbsp;<span style="color:var(--vscode-scmGraph-historyItemHoverDeletionsForeground);">${deletions}</span>`
        );
      }
      markdown.appendMarkdown('\n\n---\n\n');
    }
    const openArgs = encodeURIComponent(JSON.stringify([repo, line.sha]));
    markdown.appendMarkdown(
      `[$(git-commit) ${line.sha.slice(0, 8)}](command:githelm.commit.graph?${openArgs} "Open Commit in History")`
    );
    markdown.appendMarkdown(' ');
    const copyArgs = encodeURIComponent(JSON.stringify([line.sha]));
    markdown.appendMarkdown(`[$(copy)](command:githelm.commit.copyHash?${copyArgs} "Copy Commit Hash")`);
    if (remote !== undefined) {
      const commitUrl =
        remote.kind === 'github'
          ? `${remote.webUrl}/commit/${line.sha}`
          : `${remote.webUrl}/-/commit/${line.sha}`;
      const hostLabel = remote.kind === 'github' ? 'GitHub' : 'GitLab';
      markdown.appendMarkdown('&nbsp;&nbsp;|&nbsp;&nbsp;');
      markdown.appendMarkdown(
        `[$(github) ${t('blame.openOn', { host: hostLabel })}](${commitUrl})`
      );
    }
    return markdown;
  }

  dispose(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.cache.clear();
    this.commitCache.clear();
    this.remoteCache.clear();
    this.registration.dispose();
    this.emitter.dispose();
  }
}
