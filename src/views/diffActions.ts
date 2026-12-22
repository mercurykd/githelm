import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { parseDiff } from '../git/diff';
import { findDiffFileIndex, mapFileOldLineToNew, statusChangeMode } from '../git/diffChanges';
import type { ChangeMode } from '../git/diffChanges';
import { parseRevisionUri } from '../git/diffWalk';
import { git } from '../git/exec';
import { repoRelativePath } from '../git/fileHistory';
import {
  formatKeybinding,
  GIT_DIFF_DEFAULT_KEYBINDINGS,
  isKeybindingRule,
  keybindingsFilePath,
  normalizePlatform,
  parseKeybindingRules,
  resolveKeybinding,
} from '../git/keybindings';
import type { KeybindingPlatform, KeybindingRule } from '../git/keybindings';
import { findRepoRoot } from '../git/repo';
import { t } from '../i18n';
import { openedDiff } from './diffWalkState';
import type { DiffEntry } from './diffWalkState';

/** Context keys for the diff-editor action buttons. */
export const OPEN_CONTEXT = 'githelm.diffOpen';
export const ACCEPT_CONTEXT = 'githelm.diffAccept';
export const REJECT_CONTEXT = 'githelm.diffRevert';
export const UNSTAGE_CONTEXT = 'githelm.diffUnstage';

export type DiffAction = 'open' | 'accept' | 'reject' | 'unstage';

/** The built-in git commands the hunk buttons stand for. */
export const BUILTIN_DIFF_COMMANDS: Record<Exclude<DiffAction, 'open'>, string> = {
  accept: 'git.stageSelectedRanges',
  reject: 'git.revertSelectedRanges',
  unstage: 'git.unstageSelectedRanges',
};

export interface DiffActions {
  /** Open the working-tree file at the cursor line, or run the built-in git action. */
  run(action: DiffAction): Promise<void>;
  /** Recompute the context keys for whatever diff tab is active now. */
  sync(): Promise<void>;
  /** Stop watching keybindings.json and hide the hints. */
  dispose(): void;
}

export interface DiffActionsOptions {
  /** A refusal or a no-op that needs explaining. */
  notice: (text: string) => void;
  /** A successful change of the index or working tree. */
  notify: (text: string) => void;
  /** A file that cannot be opened because it is not in the working tree. */
  warn: (text: string) => void;
  /** Re-read the screens and the status bar after the index or working tree changed. */
  refresh: () => void;
  /** Overrides for tests; the running VS Code's keybindings.json is used by default. */
  keybindingsPath?: string;
  platform?: KeybindingPlatform;
  watchKeybindings?: boolean;
}

type HintAction = Exclude<DiffAction, 'open'>;

interface HintDefinition {
  command: string;
  title: string;
  icon: string;
  wrapper: string;
}

const HINT_DEFINITIONS: Record<HintAction, HintDefinition> = {
  accept: {
    command: 'git.stageSelectedRanges',
    title: 'Stage Selected Ranges',
    icon: '$(check)',
    wrapper: 'githelm.diff.accept',
  },
  reject: {
    command: 'git.revertSelectedRanges',
    title: 'Revert Selected Ranges',
    icon: '$(discard)',
    wrapper: 'githelm.diff.reject',
  },
  unstage: {
    command: 'git.unstageSelectedRanges',
    title: 'Unstage Selected Ranges',
    icon: '$(remove)',
    wrapper: 'githelm.diff.unstage',
  },
};

const HINT_PRIORITIES: Record<HintAction, number> = {
  accept: 99,
  reject: 98,
  unstage: 97,
};

interface DiffSide {
  original: vscode.Uri;
  modified: vscode.Uri;
}

interface ActiveDiff {
  tabLabel: string;
  original: vscode.Uri;
  modified: vscode.Uri;
  sourceUri: vscode.Uri;
  side: 'old' | 'new';
  /** 0-based line of the cursor in the side the editor is showing. */
  line: number;
  absPath: string;
  repo?: string;
  relativePath?: string;
  mode?: ChangeMode;
}

const isUri = (value: unknown): value is vscode.Uri => {
  const candidate = value as { scheme?: unknown; path?: unknown } | undefined;
  return typeof candidate?.scheme === 'string' && typeof candidate.path === 'string';
};

const uriKey = (uri: vscode.Uri): string => `${uri.scheme}:${uri.path}?${uri.query ?? ''}`;

const fileExists = (filePath: string): boolean => {
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
};

/** The path an URI names, whether it is the file on disk or a `git:` revision of it. */
const pathOfUri = (uri: vscode.Uri): string | undefined => {
  if (uri.scheme === 'file') {
    return uri.fsPath || uri.path;
  }
  if (uri.scheme === 'git') {
    const parsed = parseRevisionUri(uri.scheme, uri.query);
    if (parsed !== undefined) {
      return parsed.path;
    }
    return uri.fsPath || uri.path;
  }
  return undefined;
};

const canHoldDiff = (input: unknown): boolean =>
  !(input instanceof vscode.TabInputWebview) && !(input instanceof vscode.TabInputText);

/** The per-file pairs a diff tab is showing, from its input or from our opener record. */
const sidesOfTab = (tab: vscode.Tab): DiffSide[] | undefined => {
  if (!canHoldDiff(tab.input)) {
    return undefined;
  }
  if (tab.input instanceof vscode.TabInputTextDiff) {
    return [{ original: tab.input.original, modified: tab.input.modified }];
  }
  const input = tab.input as { diffEditors?: unknown; textDiffs?: unknown } | undefined;
  const editors = input?.diffEditors ?? input?.textDiffs;
  if (Array.isArray(editors) && editors.length > 0) {
    const sides: DiffSide[] = [];
    for (const editor of editors) {
      const pair = editor as { original?: unknown; modified?: unknown } | undefined;
      if (!isUri(pair?.original) || !isUri(pair?.modified)) {
        return undefined;
      }
      sides.push({ original: pair.original, modified: pair.modified });
    }
    return sides;
  }
  const record = openedDiff(tab.label);
  if (record !== undefined && record.entries.length > 0) {
    return record.entries.map((entry) => ({ original: entry.left, modified: entry.right }));
  }
  return undefined;
};

const changeOfPair = (
  tab: vscode.Tab,
  original: vscode.Uri,
  modified: vscode.Uri
): ChangeMode | undefined => {
  const record = openedDiff(tab.label);
  if (record === undefined) {
    return undefined;
  }
  const leftKey = uriKey(original);
  const rightKey = uriKey(modified);
  const entry: DiffEntry | undefined = record.entries.find(
    (candidate) => uriKey(candidate.left) === leftKey && uriKey(candidate.right) === rightKey
  );
  return entry?.change;
};

/** Read the active diff tab, the focused side of it, and the cursor line. */
const resolveActive = async (): Promise<ActiveDiff | undefined> => {
  const tab = vscode.window.tabGroups.activeTabGroup?.activeTab;
  const editor = vscode.window.activeTextEditor;
  if (tab === undefined || editor === undefined) {
    return undefined;
  }
  const sides = sidesOfTab(tab);
  if (sides === undefined) {
    return undefined;
  }
  const sourceUri = editor.document.uri;
  const activeKey = uriKey(sourceUri);
  let pair = sides.find(
    (side) => uriKey(side.original) === activeKey || uriKey(side.modified) === activeKey
  );
  if (pair === undefined && sides.length === 1) {
    pair = sides[0];
  }
  if (pair === undefined) {
    return undefined;
  }
  const side: 'old' | 'new' = uriKey(pair.modified) === activeKey ? 'new' : 'old';
  const absPath = pathOfUri(pair.modified) ?? pathOfUri(pair.original);
  if (absPath === undefined) {
    return undefined;
  }
  const repo = await findRepoRoot(path.dirname(absPath));
  const relativePath = repo === undefined ? undefined : repoRelativePath(repo, absPath);
  const recorded = changeOfPair(tab, pair.original, pair.modified);
  const mode =
    recorded ??
    statusChangeMode(pair.original, pair.modified, {
      rightFileExists: fileExists(absPath),
    });
  return {
    tabLabel: tab.label,
    original: pair.original,
    modified: pair.modified,
    sourceUri,
    side,
    line: editor.selection.active.line,
    absPath,
    ...(repo === undefined ? {} : { repo }),
    ...(relativePath === undefined ? {} : { relativePath }),
    ...(mode === undefined ? {} : { mode }),
  };
};

/**
 * The line in the working-tree file that corresponds to a line of a `git:` revision.
 * `git diff <ref> -- <path>` reads the revision as the old side and the working tree as
 * the new one, so the same mapping that puts a cursor line across a diff applies here.
 */
const mapRevisionLineToWorktree = async (
  repo: string,
  relativePath: string,
  ref: string,
  line: number
): Promise<number | undefined> => {
  // `~` is the built-in git extension's marker for the working-tree comparison's
  // original side (the index when the file is staged, HEAD otherwise) — the same side
  // as the index-only `git diff` with no ref. `~N` is conflict stage N.
  const revision = ref === '~' ? '' : /^~[1-3]$/.test(ref) ? ref.replace('~', ':') : ref;
  const args = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '-U0'];
  if (revision !== '') {
    args.push(revision);
  }
  args.push('--', relativePath);
  const result = await git(repo, args);
  if (result.code !== 0 || result.stdout.trim() === '') {
    return undefined;
  }
  const parsed = parseDiff(result.stdout);
  const fileIndex = findDiffFileIndex(parsed, relativePath);
  if (fileIndex === undefined) {
    return undefined;
  }
  return mapFileOldLineToNew(parsed.files[fileIndex], line);
};

const revealLine = (editor: vscode.TextEditor, line: number): void => {
  const target = Math.max(0, Math.min(line, Math.max(0, editor.document.lineCount - 1)));
  editor.selection = new vscode.Selection(target, 0, target, 0);
  editor.revealRange(
    new vscode.Range(target, 0, target, 0),
    vscode.TextEditorRevealType.InCenterIfOutsideViewport
  );
};

export function createDiffActions(options: DiffActionsOptions): DiffActions {
  let applied = '';
  let generation = 0;
  let lastKey: string | undefined;
  let lastState: ActiveDiff | undefined;

  const setContext = (key: string, value: boolean): Thenable<unknown> =>
    vscode.commands.executeCommand('setContext', key, value);

  const platform = options.platform ?? normalizePlatform();
  const keybindingsPath =
    options.keybindingsPath ??
    keybindingsFilePath({
      appName: (vscode.env as { appName?: string } | undefined)?.appName,
      ...(options.platform === undefined ? {} : { platform: options.platform }),
    });

  const defaultRules = (): readonly KeybindingRule[] => {
    const rules: KeybindingRule[] = [];
    try {
      const extensions = (vscode as { extensions?: typeof vscode.extensions }).extensions;
      const raw = extensions?.getExtension('vscode.git')?.packageJSON?.contributes?.keybindings;
      if (Array.isArray(raw)) {
        rules.push(...raw.filter(isKeybindingRule));
      }
    } catch {
      // The built-in git extension is not queryable in this host; use the fallback below.
    }
    rules.push(...GIT_DIFF_DEFAULT_KEYBINDINGS);
    return rules;
  };

  const readUserRules = (): KeybindingRule[] => {
    try {
      if (!fs.existsSync(keybindingsPath)) {
        return [];
      }
      return parseKeybindingRules(fs.readFileSync(keybindingsPath, 'utf8'));
    } catch {
      return [];
    }
  };

  const hintItems: Partial<Record<HintAction, vscode.StatusBarItem>> = {};
  if (typeof vscode.window.createStatusBarItem === 'function') {
    for (const action of ['accept', 'reject', 'unstage'] as const) {
      try {
        const item = vscode.window.createStatusBarItem(
          vscode.StatusBarAlignment.Left,
          HINT_PRIORITIES[action]
        );
        item.name = `Git Helm: ${HINT_DEFINITIONS[action].title}`;
        item.command = HINT_DEFINITIONS[action].wrapper;
        hintItems[action] = item;
      } catch {
        // A host without status bar items simply gets no hints.
      }
    }
  }

  let lastMode: ChangeMode | undefined;
  const updateHints = (mode: ChangeMode | undefined): void => {
    lastMode = mode;
    const defaults = defaultRules();
    const userRules = readUserRules();
    for (const action of ['accept', 'reject', 'unstage'] as const) {
      const item = hintItems[action];
      if (item === undefined) {
        continue;
      }
      const definition = HINT_DEFINITIONS[action];
      const visible =
        (mode === 'unstaged' && action !== 'unstage') ||
        (mode === 'staged' && action === 'unstage');
      if (!visible) {
        item.hide();
        continue;
      }
      const key = resolveKeybinding(definition.command, defaults, userRules, platform);
      const label = key === undefined ? undefined : formatKeybinding(key, platform);
      const suffix = label === undefined ? '' : ` (${label})`;
      item.text = `${definition.icon} ${definition.title}${suffix}`;
      item.tooltip = `${definition.title}${suffix}`;
      item.command = definition.wrapper;
      item.show();
    }
  };

  const onKeybindingsFileChange = (): void => {
    updateHints(lastMode);
  };
  let keybindingsWatcher: ReturnType<typeof fs.watchFile> | undefined;
  if (options.watchKeybindings !== false && typeof fs.watchFile === 'function') {
    try {
      keybindingsWatcher = fs.watchFile(
        keybindingsPath,
        { interval: 1000 },
        onKeybindingsFileChange
      );
      (keybindingsWatcher as unknown as { unref?: () => void }).unref?.();
    } catch {
      keybindingsWatcher = undefined;
    }
  }

  const dispose = (): void => {
    if (keybindingsWatcher !== undefined) {
      try {
        fs.unwatchFile(keybindingsPath, onKeybindingsFileChange);
      } catch {
        // Ignore a watcher that was already removed.
      }
      keybindingsWatcher = undefined;
    }
    for (const item of Object.values(hintItems)) {
      item?.hide();
      item?.dispose();
    }
  };

  const openAtCursor = async (state: ActiveDiff): Promise<void> => {
    if (!fileExists(state.absPath)) {
      options.warn(t('diff.open.missing', { path: state.relativePath ?? state.absPath }));
      return;
    }
    let line = state.line + 1;
    if (state.sourceUri.scheme === 'git' && state.repo !== undefined && state.relativePath !== undefined) {
      const parsed = parseRevisionUri(state.sourceUri.scheme, state.sourceUri.query);
      if (parsed !== undefined) {
        const mapped = await mapRevisionLineToWorktree(
          state.repo,
          state.relativePath,
          parsed.ref,
          line
        );
        if (mapped !== undefined) {
          line = mapped;
        }
      }
    }
    const editor = await vscode.window.showTextDocument(vscode.Uri.file(state.absPath), {
      preview: false,
    });
    if (editor !== undefined) {
      revealLine(editor, Math.max(0, line - 1));
    }
  };

  const run = async (action: DiffAction): Promise<void> => {
    const state = await resolveActive();
    if (state === undefined) {
      options.notice(t('msg.notDiff'));
      return;
    }
    if (action === 'open') {
      await openAtCursor(state);
      return;
    }
    const expected = action === 'unstage' ? 'staged' : 'unstaged';
    if (state.mode !== expected) {
      options.notice(t('diff.hunk.readOnly'));
      return;
    }
    // Delegate to the built-in git extension exactly as its own menu item does: the
    // command reads the active diff editor's cursor/selection and stages, reverts or
    // unstages those ranges, with the same diff calculation the SCM view uses.
    await vscode.commands.executeCommand(BUILTIN_DIFF_COMMANDS[action]);
    options.refresh();
  };

  const sync = async (): Promise<void> => {
    const mine = ++generation;
    const tab = vscode.window.tabGroups.activeTabGroup?.activeTab;
    const editor = vscode.window.activeTextEditor;
    const key =
      tab === undefined || editor === undefined
        ? ''
        : `${tab.label}\u0000${uriKey(editor.document.uri)}`;
    let state: ActiveDiff | undefined;
    if (key !== '' && key === lastKey) {
      state = lastState;
    } else {
      try {
        state = key === '' ? undefined : await resolveActive();
      } catch {
        state = undefined;
      }
      lastKey = key;
      lastState = state;
    }
    if (mine !== generation) {
      return;
    }
    const mode = state?.mode;
    updateHints(mode);
    const next = state === undefined ? '' : `${key}\u0000${mode ?? ''}`;
    if (next === applied) {
      return;
    }
    applied = next;
    await setContext(OPEN_CONTEXT, state !== undefined);
    await setContext(ACCEPT_CONTEXT, mode === 'unstaged');
    await setContext(REJECT_CONTEXT, mode === 'unstaged');
    await setContext(UNSTAGE_CONTEXT, mode === 'staged');
  };

  return { run, sync, dispose };
}
