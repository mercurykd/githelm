import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { diffArgs, parseDiff } from '../src/git/diff';
import {
  findDiffFileIndex,
  hunkIndexAtLine,
  mapFileOldLineToNew,
  statusChangeMode,
} from '../src/git/diffChanges';
import { git } from '../src/git/exec';
import { buildPatch, selectionForHunk } from '../src/git/patch';
import { applyPatchToWorktree } from '../src/git/stage';
import { createTempRepo } from './helpers/tempRepo';

const side = (scheme: string, path: string, ref: string) => ({
  scheme,
  query: scheme === 'git' ? JSON.stringify({ path, ref }) : '',
});

const SIMPLE_DIFF = [
  'diff --git a/file.txt b/file.txt',
  '--- a/file.txt',
  '+++ b/file.txt',
  '@@ -1,4 +1,5 @@',
  ' a',
  '-b',
  '+B',
  ' c',
  '+d',
  ' e',
  '',
].join('\n');

describe('which status diff a pair is', () => {
  it('reads the unstaged pair index ↔ working tree as unstaged', () => {
    assert.equal(statusChangeMode(side('git', '/repo/a.txt', ''), side('file', '/repo/a.txt', '')), 'unstaged');
    assert.equal(
      statusChangeMode(side('git', '/repo/a.txt', ''), side('file', '/repo/a.txt', ''), {
        rightFileExists: false,
      }),
      'unstaged'
    );
    // The built-in git extension writes the original side of a working-tree diff as `~`.
    assert.equal(statusChangeMode(side('git', '/repo/a.txt', '~'), side('file', '/repo/a.txt', '')), 'unstaged');
  });

  it('reads the staged pair HEAD ↔ index as staged', () => {
    assert.equal(statusChangeMode(side('git', '/repo/a.txt', 'HEAD'), side('git', '/repo/a.txt', '')), 'staged');
  });

  it('reads a staged deletion whose missing file is the right side as staged', () => {
    assert.equal(
      statusChangeMode(side('git', '/repo/a.txt', 'HEAD'), side('file', '/repo/a.txt', ''), {
        rightFileExists: false,
      }),
      'staged'
    );
  });

  it('refuses conflicts, stashes, commit pairs and two files on disk', () => {
    assert.equal(statusChangeMode(side('git', '/repo/a.txt', ':1'), side('file', '/repo/a.txt', '')), undefined);
    assert.equal(
      statusChangeMode(side('git', '/repo/a.txt', 'stash@{0}^'), side('git', '/repo/a.txt', 'stash@{0}')),
      undefined
    );
    assert.equal(statusChangeMode(side('git', '/repo/a.txt', 'HEAD^'), side('git', '/repo/a.txt', 'HEAD')), undefined);
    assert.equal(statusChangeMode(side('file', '/repo/a.txt', ''), side('file', '/repo/a.txt', '')), undefined);
    assert.equal(statusChangeMode(side('git', '/repo/a.txt', 'HEAD'), side('file', '/repo/a.txt', '')), undefined);
  });
});

describe('finding a hunk and a file at a line', () => {
  it('finds the file by its path even with Windows separators', () => {
    const parsed = parseDiff(SIMPLE_DIFF);
    assert.equal(findDiffFileIndex(parsed, 'file.txt'), 0);
    assert.equal(findDiffFileIndex(parsed, 'sub\\file.txt'), 0, 'a one-file diff is the fallback');
  });

  it('finds the hunk covering the old or new line, context included', () => {
    const file = parseDiff(SIMPLE_DIFF).files[0];
    // The hunk covers old lines 1..4 and new lines 1..5.
    assert.equal(hunkIndexAtLine(file, 'old', 1), 0);
    assert.equal(hunkIndexAtLine(file, 'old', 4), 0);
    assert.equal(hunkIndexAtLine(file, 'old', 5), undefined);
    assert.equal(hunkIndexAtLine(file, 'new', 5), 0);
    assert.equal(hunkIndexAtLine(file, 'new', 6), undefined);
  });

  it('accepts either line around a pure insertion', () => {
    const insertion = parseDiff(
      [
        'diff --git a/file.txt b/file.txt',
        '--- a/file.txt',
        '+++ b/file.txt',
        '@@ -2,0 +3,1 @@',
        '+x',
        '',
      ].join('\n')
    ).files[0];
    assert.equal(hunkIndexAtLine(insertion, 'old', 1), undefined);
    assert.equal(hunkIndexAtLine(insertion, 'old', 2), 0);
    assert.equal(hunkIndexAtLine(insertion, 'old', 3), 0);
    assert.equal(hunkIndexAtLine(insertion, 'new', 3), 0);
  });
});

describe('mapping a cursor line from an old side to the working tree', () => {
  it('keeps context lines and follows additions and removals', () => {
    const file = parseDiff(SIMPLE_DIFF).files[0];
    // old a,b,c,e -> new a,B,c,d,e
    assert.equal(mapFileOldLineToNew(file, 1), 1);
    assert.equal(mapFileOldLineToNew(file, 2), 2, 'a removed line lands on the line that replaced it');
    assert.equal(mapFileOldLineToNew(file, 3), 3);
    assert.equal(mapFileOldLineToNew(file, 4), 5);
    assert.equal(mapFileOldLineToNew(file, 5), 6, 'lines after the hunk shift by the net change');
  });

  it('handles pure insertions and deletions', () => {
    const insertion = parseDiff(
      [
        'diff --git a/file.txt b/file.txt',
        '--- a/file.txt',
        '+++ b/file.txt',
        '@@ -2,0 +3,1 @@',
        '+x',
        '',
      ].join('\n')
    ).files[0];
    assert.equal(mapFileOldLineToNew(insertion, 1), 1);
    assert.equal(mapFileOldLineToNew(insertion, 2), 2);
    assert.equal(mapFileOldLineToNew(insertion, 3), 4);

    const deletion = parseDiff(
      [
        'diff --git a/file.txt b/file.txt',
        '--- a/file.txt',
        '+++ b/file.txt',
        '@@ -2,2 +1,0 @@',
        '-b',
        '-c',
        '',
      ].join('\n')
    ).files[0];
    assert.equal(mapFileOldLineToNew(deletion, 1), 1);
    assert.equal(mapFileOldLineToNew(deletion, 2), 2);
    assert.equal(mapFileOldLineToNew(deletion, 4), 2);
  });

  it('carries the shift across two hunks', () => {
    const file = parseDiff(
      [
        'diff --git a/file.txt b/file.txt',
        '--- a/file.txt',
        '+++ b/file.txt',
        '@@ -1,2 +1,3 @@',
        ' a',
        '+x',
        ' b',
        '@@ -10,2 +11,2 @@',
        ' j',
        '-k',
        '+K',
        ' l',
        '',
      ].join('\n')
    ).files[0];
    assert.equal(mapFileOldLineToNew(file, 5), 6);
    assert.equal(mapFileOldLineToNew(file, 10), 11);
    assert.equal(mapFileOldLineToNew(file, 11), 12);
    assert.equal(mapFileOldLineToNew(file, 12), 13);
  });
});

describe('reverting one hunk in the working tree', () => {
  it('reverts only the hunk under the cursor and leaves the other hunk and the index alone', async () => {
    const content = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join('\n');
    const repo = createTempRepo({ commits: [{ 'file.txt': `${content}\n` }] });
    try {
      const changed = content.replace('line 3\n', 'line 3 CHANGED\n').replace('line 25', 'line 25 CHANGED');
      repo.write('file.txt', `${changed}\n`);
      const diff = await git(repo.dir, diffArgs('unstaged', ['file.txt']));
      assert.equal(diff.code, 0, diff.stderr);
      const parsed = parseDiff(diff.stdout);
      const file = parsed.files[0];
      assert.equal(file.hunks.length, 2);
      const selection = selectionForHunk(parsed, 0, 1);
      const patch = buildPatch(parsed, selection);
      assert.ok(patch.includes('line 25 CHANGED'));
      assert.ok(!patch.includes('line 3 CHANGED'));

      await applyPatchToWorktree(repo.dir, patch, { reverse: true });

      const worktree = repo.read('file.txt');
      assert.ok(worktree.includes('line 3 CHANGED'), 'the other hunk stays in the working tree');
      assert.ok(worktree.includes('line 25\n'), 'the selected hunk is back to the index version');
      assert.ok(!worktree.includes('line 25 CHANGED'));
      assert.equal(repo.readIndex('file.txt'), `${content}\n`, 'the index is untouched');
    } finally {
      repo.dispose();
    }
  });
});
