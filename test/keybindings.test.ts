import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  formatKeybinding,
  GIT_DIFF_DEFAULT_KEYBINDINGS,
  keybindingsFilePath,
  parseJsonc,
  parseKeybindingRules,
  resolveKeybinding,
} from '../src/git/keybindings';

const rule = (command: string, key: string, extra: Record<string, string> = {}) => ({
  command,
  key,
  ...extra,
});

describe('keybindings.json parsing', () => {
  it('strips comments and trailing commas but keeps comment-like text in strings', () => {
    const parsed = parseJsonc(
      `\uFEFF[
        // a line comment
        { "key": "ctrl+alt+a", "command": "a.b", "when": "x == '// not a comment'" },
        /* a block comment */
        { "key": "ctrl+alt+b", "command": "c.d", },
      ]`
    );
    assert.deepEqual(parsed, [
      { key: 'ctrl+alt+a', command: 'a.b', when: "x == '// not a comment'" },
      { key: 'ctrl+alt+b', command: 'c.d' },
    ]);
  });

  it('returns no rules for malformed files instead of throwing', () => {
    assert.deepEqual(parseKeybindingRules('{ not json'), []);
    assert.deepEqual(parseKeybindingRules('{ "key": "x" }'), []);
  });
});

describe('formatting keybindings', () => {
  it('formats the default built-in git shortcuts on Windows and Linux', () => {
    assert.equal(formatKeybinding('ctrl+k ctrl+alt+s', 'win32'), 'Ctrl+K Ctrl+Alt+S');
    assert.equal(formatKeybinding('ctrl+k ctrl+r', 'linux'), 'Ctrl+K Ctrl+R');
    assert.equal(formatKeybinding('ctrl+shift+x', 'win32'), 'Ctrl+Shift+X');
  });

  it('uses macOS symbols on macOS', () => {
    assert.equal(formatKeybinding('cmd+k cmd+alt+s', 'darwin'), '⌘K ⌘⌥S');
    assert.equal(formatKeybinding('ctrl+shift+x', 'darwin'), '⌃⇧X');
  });
});

describe('resolving the current keybinding', () => {
  it('uses the built-in default when the user has no override', () => {
    assert.equal(
      resolveKeybinding('git.stageSelectedRanges', GIT_DIFF_DEFAULT_KEYBINDINGS, [], 'win32'),
      'ctrl+k ctrl+alt+s'
    );
  });

  it('lets a user binding override the default', () => {
    assert.equal(
      resolveKeybinding(
        'git.stageSelectedRanges',
        GIT_DIFF_DEFAULT_KEYBINDINGS,
        [rule('git.stageSelectedRanges', 'ctrl+alt+u')],
        'win32'
      ),
      'ctrl+alt+u'
    );
  });

  it('uses platform-specific overrides when present', () => {
    const rules = [
      { command: 'git.revertSelectedRanges', key: 'ctrl+alt+r', mac: 'cmd+alt+r' },
    ];
    assert.equal(
      resolveKeybinding('git.revertSelectedRanges', GIT_DIFF_DEFAULT_KEYBINDINGS, rules, 'win32'),
      'ctrl+alt+r'
    );
    assert.equal(
      resolveKeybinding('git.revertSelectedRanges', GIT_DIFF_DEFAULT_KEYBINDINGS, rules, 'darwin'),
      'cmd+alt+r'
    );
  });

  it('removes the default with a -command entry', () => {
    assert.equal(
      resolveKeybinding(
        'git.revertSelectedRanges',
        GIT_DIFF_DEFAULT_KEYBINDINGS,
        [rule('-git.revertSelectedRanges', 'ctrl+k ctrl+r')],
        'win32'
      ),
      undefined
    );
    // A removal for another command leaves this one alone.
    assert.equal(
      resolveKeybinding(
        'git.revertSelectedRanges',
        GIT_DIFF_DEFAULT_KEYBINDINGS,
        [rule('-git.stageSelectedRanges', 'ctrl+k ctrl+alt+s')],
        'win32'
      ),
      'ctrl+k ctrl+r'
    );
  });

  it('handles a removal followed by a new binding', () => {
    assert.equal(
      resolveKeybinding(
        'git.stageSelectedRanges',
        GIT_DIFF_DEFAULT_KEYBINDINGS,
        [
          rule('-git.stageSelectedRanges', 'ctrl+k ctrl+alt+s'),
          rule('git.stageSelectedRanges', 'ctrl+alt+u'),
        ],
        'win32'
      ),
      'ctrl+alt+u'
    );
  });

  it('treats reassigning the default chord to another command as shadowing it', () => {
    assert.equal(
      resolveKeybinding(
        'git.revertSelectedRanges',
        GIT_DIFF_DEFAULT_KEYBINDINGS,
        [rule('workbench.action.other', 'ctrl+k ctrl+r')],
        'win32'
      ),
      undefined
    );
  });
});

describe('the keybindings.json location', () => {
  it('uses the application folder under APPDATA on Windows', () => {
    assert.equal(
      keybindingsFilePath({
        platform: 'win32',
        env: { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' },
        homedir: 'C:\\Users\\me',
        argv: [],
      }),
      'C:\\Users\\me\\AppData\\Roaming\\Code\\User\\keybindings.json'
    );
    assert.equal(
      keybindingsFilePath({
        platform: 'win32',
        appName: 'Visual Studio Code Insiders',
        env: { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' },
        homedir: 'C:\\Users\\me',
        argv: [],
      }),
      'C:\\Users\\me\\AppData\\Roaming\\Code - Insiders\\User\\keybindings.json'
    );
  });

  it('honours --user-data-dir and VSCODE_PORTABLE', () => {
    assert.equal(
      keybindingsFilePath({
        platform: 'win32',
        env: { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' },
        homedir: 'C:\\Users\\me',
        argv: ['code', '--user-data-dir', 'D:\\profile'],
      }),
      path.join('D:\\profile', 'User', 'keybindings.json')
    );
    assert.equal(
      keybindingsFilePath({
        platform: 'linux',
        env: { VSCODE_PORTABLE: '/portable' },
        homedir: os.homedir(),
        argv: [],
      }),
      path.join('/portable', 'user-data', 'User', 'keybindings.json')
    );
  });
});
