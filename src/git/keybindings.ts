import os from 'node:os';
import path from 'node:path';

/** One keybinding rule as it appears in package.json or keybindings.json. */
export interface KeybindingRule {
  key?: string;
  mac?: string;
  linux?: string;
  win?: string;
  command: string;
  when?: string;
}

export type KeybindingPlatform = 'win32' | 'darwin' | 'linux';

/** The built-in git keybindings, used when the built-in git extension cannot be queried. */
export const GIT_DIFF_DEFAULT_KEYBINDINGS: readonly KeybindingRule[] = [
  {
    command: 'git.stageSelectedRanges',
    key: 'ctrl+k ctrl+alt+s',
    mac: 'cmd+k cmd+alt+s',
    when: 'editorTextFocus && resourceScheme == file',
  },
  {
    command: 'git.revertSelectedRanges',
    key: 'ctrl+k ctrl+r',
    mac: 'cmd+k cmd+r',
    when: 'editorTextFocus && resourceScheme == file',
  },
  {
    command: 'git.unstageSelectedRanges',
    key: 'ctrl+k ctrl+n',
    mac: 'cmd+k cmd+n',
    when: 'editorTextFocus && isInDiffEditor && isInDiffRightEditor && resourceScheme == git',
  },
];

const PLATFORM_FIELD: Record<KeybindingPlatform, 'win' | 'mac' | 'linux'> = {
  win32: 'win',
  darwin: 'mac',
  linux: 'linux',
};

export function normalizePlatform(platform: string = process.platform): KeybindingPlatform {
  return platform === 'darwin' || platform === 'linux' ? platform : 'win32';
}

/** The key chord a rule uses on one platform, following the `platform ?? key` order. */
export function keyForPlatform(rule: KeybindingRule, platform: KeybindingPlatform): string | undefined {
  const specific = rule[PLATFORM_FIELD[platform]];
  const value = typeof specific === 'string' && specific.trim() !== '' ? specific : rule.key;
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * Strips comments and trailing commas from a JSONC file. Keybindings.json is JSONC,
 * so comments and a trailing comma after the last entry are normal.
 */
export function parseJsonc(text: string): unknown {
  const source = text.replace(/^\uFEFF/, '');
  const withoutComments: string[] = [];
  let inString = false;
  let escaped = false;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    const next = source[index + 1];
    if (inString) {
      withoutComments.push(char);
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      withoutComments.push(char);
      continue;
    }
    if (char === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') {
        index += 1;
      }
      if (index < source.length) {
        withoutComments.push('\n');
      }
      continue;
    }
    if (char === '/' && next === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        index += 1;
      }
      index += 1;
      withoutComments.push(' ');
      continue;
    }
    withoutComments.push(char);
  }

  const stripped = withoutComments.join('');
  const withoutTrailingCommas: string[] = [];
  inString = false;
  escaped = false;
  for (let index = 0; index < stripped.length; index++) {
    const char = stripped[index];
    if (inString) {
      withoutTrailingCommas.push(char);
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      withoutTrailingCommas.push(char);
      continue;
    }
    if (char === ',') {
      let lookahead = index + 1;
      while (lookahead < stripped.length && /\s/.test(stripped[lookahead])) {
        lookahead += 1;
      }
      const after = stripped[lookahead];
      if (after === '}' || after === ']') {
        continue;
      }
    }
    withoutTrailingCommas.push(char);
  }
  return JSON.parse(withoutTrailingCommas.join(''));
}

export function isKeybindingRule(value: unknown): value is KeybindingRule {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.command !== 'string') {
    return false;
  }
  for (const field of ['key', 'mac', 'linux', 'win', 'when'] as const) {
    if (candidate[field] !== undefined && typeof candidate[field] !== 'string') {
      return false;
    }
  }
  return true;
}

/** The rules in a keybindings.json document, tolerating a malformed file. */
export function parseKeybindingRules(text: string): KeybindingRule[] {
  try {
    const parsed = parseJsonc(text);
    return Array.isArray(parsed) ? parsed.filter(isKeybindingRule) : [];
  } catch {
    return [];
  }
}

const normalizeKey = (key: string): string => key.trim().toLowerCase().replace(/\s+/g, ' ');
const removePrefix = (key: string): { key: string; remove: boolean } =>
  key.startsWith('-') ? { key: key.slice(1), remove: true } : { key, remove: false };

/**
 * The effective keybinding for a command: the built-in default with the user's
 * keybindings.json applied on top (positive bindings override, `-command` and
 * `-key` remove, and reassigning a chord to another command shadows the default).
 */
export function resolveKeybinding(
  command: string,
  defaults: readonly KeybindingRule[],
  userRules: readonly KeybindingRule[],
  platform: KeybindingPlatform = normalizePlatform()
): string | undefined {
  const defaultRule = defaults.find((rule) => rule.command === command);
  let activeDefault = defaultRule === undefined ? undefined : keyForPlatform(defaultRule, platform);
  let activeUser: string | undefined;

  for (const rule of userRules) {
    const rawKey = keyForPlatform(rule, platform);
    const key = rawKey === undefined ? undefined : removePrefix(rawKey);
    if (rule.command === `-${command}` || (rule.command === command && key?.remove === true)) {
      if (key === undefined || key.key.trim() === '') {
        activeDefault = undefined;
        activeUser = undefined;
        continue;
      }
      const removed = normalizeKey(key.key);
      if (activeDefault !== undefined && normalizeKey(activeDefault) === removed) {
        activeDefault = undefined;
      }
      if (activeUser !== undefined && normalizeKey(activeUser) === removed) {
        activeUser = undefined;
      }
      continue;
    }
    if (rule.command.trim() === command.trim()) {
      if (key === undefined || key.key.trim() === '') {
        continue;
      }
      if (key.remove) {
        const removed = normalizeKey(key.key);
        if (activeDefault !== undefined && normalizeKey(activeDefault) === removed) {
          activeDefault = undefined;
        }
        if (activeUser !== undefined && normalizeKey(activeUser) === removed) {
          activeUser = undefined;
        }
        continue;
      }
      activeUser = key.key;
      continue;
    }
    if (key === undefined || key.key.trim() === '' || key.remove) {
      continue;
    }
    const reassigned = normalizeKey(key.key);
    if (activeDefault !== undefined && normalizeKey(activeDefault) === reassigned) {
      activeDefault = undefined;
    }
    if (activeUser !== undefined && normalizeKey(activeUser) === reassigned) {
      activeUser = undefined;
    }
  }

  return activeUser ?? activeDefault;
}

const KEY_NAMES: Record<string, string> = {
  space: 'Space',
  tab: 'Tab',
  enter: 'Enter',
  escape: 'Esc',
  backspace: 'Backspace',
  delete: 'Delete',
  insert: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  plus: '+',
};

/** Formats a VS Code key chord (`ctrl+k ctrl+r`) the way VS Code labels it. */
export function formatKeybinding(
  key: string,
  platform: KeybindingPlatform = normalizePlatform()
): string {
  return key
    .trim()
    .split(/\s+/)
    .filter((chord) => chord.length > 0)
    .map((chord) => formatChord(chord, platform))
    .join(' ');
}

function formatChord(chord: string, platform: KeybindingPlatform): string {
  const tokens = chord.split('+');
  // `ctrl++` means Ctrl and the plus key; a trailing empty token is the `+` key.
  if (tokens.length > 1 && tokens[tokens.length - 1] === '') {
    tokens.pop();
    tokens.push('plus');
  }
  const parts: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index].trim().toLowerCase();
    if (token === '') {
      continue;
    }
    const isLast = index === tokens.length - 1;
    if (!isLast) {
      parts.push(modifierLabel(token, platform));
    } else {
      parts.push(keyLabel(token));
    }
  }
  return parts.join(platform === 'darwin' ? '' : '+');
}

function modifierLabel(token: string, platform: KeybindingPlatform): string {
  if (platform === 'darwin') {
    if (token === 'ctrl' || token === 'control') return '⌃';
    if (token === 'shift') return '⇧';
    if (token === 'alt' || token === 'option') return '⌥';
    if (token === 'cmd' || token === 'meta' || token === 'win') return '⌘';
  } else {
    if (token === 'ctrl' || token === 'control') return 'Ctrl';
    if (token === 'shift') return 'Shift';
    if (token === 'alt' || token === 'option') return 'Alt';
    if (token === 'cmd' || token === 'meta' || token === 'win' || token === 'super') return 'Win';
  }
  return token.length === 1 ? token.toUpperCase() : token[0].toUpperCase() + token.slice(1);
}

function keyLabel(token: string): string {
  return KEY_NAMES[token] ?? token.toUpperCase();
}

export interface KeybindingsPathOptions {
  platform?: NodeJS.Platform;
  appName?: string;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  argv?: readonly string[];
}

/** The name VS Code uses for the user-data folder of this application. */
export function applicationFolder(appName = 'Visual Studio Code'): string {
  if (/insiders/i.test(appName)) return 'Code - Insiders';
  if (/vscodium/i.test(appName)) return 'VSCodium';
  if (/cursor/i.test(appName)) return 'Cursor';
  if (/windsurf/i.test(appName)) return 'Windsurf';
  return 'Code';
}

/** The user's keybindings.json path for the running VS Code flavour. */
export function keybindingsFilePath(options: KeybindingsPathOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homedir = options.homedir ?? os.homedir();
  const argv = options.argv ?? process.argv;
  const join = platform === 'win32' ? path.win32.join : path.posix.join;

  const portable = env.VSCODE_PORTABLE;
  if (portable && portable.trim() !== '') {
    return join(portable, 'user-data', 'User', 'keybindings.json');
  }
  const dirArg = userDataDirArg(argv);
  if (dirArg !== undefined) {
    return join(dirArg, 'User', 'keybindings.json');
  }
  const folder = applicationFolder(options.appName);
  if (platform === 'darwin') {
    return join(homedir, 'Library', 'Application Support', folder, 'User', 'keybindings.json');
  }
  if (platform === 'win32') {
    const appData = env.APPDATA && env.APPDATA.trim() !== '' ? env.APPDATA : join(homedir, 'AppData', 'Roaming');
    return join(appData, folder, 'User', 'keybindings.json');
  }
  const xdg = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim() !== '' ? env.XDG_CONFIG_HOME : join(homedir, '.config');
  return join(xdg, folder, 'User', 'keybindings.json');
}

function userDataDirArg(argv: readonly string[]): string | undefined {
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--user-data-dir' && index + 1 < argv.length) {
      return argv[index + 1];
    }
    if (arg.startsWith('--user-data-dir=')) {
      return arg.slice('--user-data-dir='.length);
    }
  }
  return undefined;
}
