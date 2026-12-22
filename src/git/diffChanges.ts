import type { DiffFile, ParsedDiff } from './diff';
import { isStageRef, isStashRef, parseRevisionUri } from './diffWalk';

/** Which layer of the status a diff compares: index ↔ working tree, or HEAD ↔ index. */
export type ChangeMode = 'unstaged' | 'staged';

/** The URI pieces the classification needs; a `vscode.Uri` satisfies it. */
export interface UriSide {
  scheme: string;
  query: string;
}

/**
 * The status layer a diff pair belongs to, when it is a pair the hunk buttons may change.
 *
 * Unstaged (and untracked) diffs compare the index (`git:` with `ref: ''`) against the
 * file on disk. Staged diffs compare HEAD against the index (`git:` with `ref: ''` on the
 * right). A conflict side (`:1`), a stash, a commit pair and two files on disk are
 * read-only as far as these actions go, so they are refused here.
 */
export function statusChangeMode(
  left: UriSide,
  right: UriSide,
  options: { rightFileExists?: boolean } = {}
): ChangeMode | undefined {
  if (left.scheme !== 'git') {
    return undefined;
  }
  const leftRef = parseRevisionUri(left.scheme, left.query);
  if (leftRef === undefined || isStageRef(leftRef.ref) || isStashRef(leftRef.ref)) {
    return undefined;
  }
  if (right.scheme === 'file') {
    // The built-in git extension opens a working-tree change with the special ref `~`
    // on the original side (`~1`/`~2`/`~3` are conflict stages, not status changes).
    if (leftRef.ref === '' || leftRef.ref === '~') {
      return 'unstaged';
    }
    // A staged deletion has no index side the git extension can serve, so the opener
    // compares HEAD with the (absent) file on disk. It is a staged change, not an
    // unstaged one.
    if (options.rightFileExists === false) {
      return 'staged';
    }
    return undefined;
  }
  if (right.scheme !== 'git') {
    return undefined;
  }
  const rightRef = parseRevisionUri(right.scheme, right.query);
  if (rightRef === undefined || isStageRef(rightRef.ref) || isStashRef(rightRef.ref)) {
    return undefined;
  }
  if (leftRef.ref !== '' && rightRef.ref === '' && rightRef.path === leftRef.path) {
    return 'staged';
  }
  return undefined;
}

/** Index of the file a path names in a parsed diff, matched by its new or old path. */
export function findDiffFileIndex(parsed: ParsedDiff, relativePath: string): number | undefined {
  const wanted = normalizeDiffPath(relativePath);
  for (let index = 0; index < parsed.files.length; index++) {
    const file = parsed.files[index];
    if (normalizeDiffPath(file.path) === wanted || normalizeDiffPath(file.oldPath) === wanted) {
      return index;
    }
  }
  // A diff scoped to one path normally holds that one file, even when the path was
  // quoted or renamed in a way the parser does not have to reproduce.
  return parsed.files.length === 1 ? 0 : undefined;
}

function normalizeDiffPath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * The hunk that covers a 1-based line of one side of the file, including the context
 * lines git puts around the change. A pure insertion has no old-side lines of its own,
 * so the two lines around the insertion point both belong to it.
 */
export function hunkIndexAtLine(file: DiffFile, side: 'old' | 'new', line: number): number | undefined {
  for (let index = 0; index < file.hunks.length; index++) {
    const hunk = file.hunks[index];
    const start = side === 'old' ? hunk.oldStart : hunk.newStart;
    const count = side === 'old' ? hunk.oldLines : hunk.newLines;
    if (count === 0) {
      if (line >= start && line <= start + 1) {
        return index;
      }
    } else if (line >= start && line < start + count) {
      return index;
    }
  }
  return undefined;
}

/**
 * Maps a 1-based line of the old side of one file diff to the matching line on the new
 * side. Unchanged lines keep their number plus the shifts of the earlier hunks; a removed
 * line lands on the line that took its place. Used by `open` to take a cursor line from a
 * read-only revision side to the working-tree file.
 */
export function mapFileOldLineToNew(file: DiffFile, line: number): number {
  let delta = 0;
  for (const hunk of file.hunks) {
    const oldEnd = hunk.oldStart + hunk.oldLines;
    if (hunk.oldLines > 0 && line >= hunk.oldStart && line < oldEnd) {
      let oldPos = hunk.oldStart;
      let newPos = hunk.newLines === 0 ? hunk.newStart + 1 : hunk.newStart;
      for (const body of hunk.lines) {
        if (body.kind === 'context') {
          if (line === oldPos) {
            return newPos;
          }
          oldPos += 1;
          newPos += 1;
        } else if (body.kind === 'del') {
          if (line === oldPos) {
            return newPos;
          }
          oldPos += 1;
        } else if (body.kind === 'add') {
          newPos += 1;
        }
      }
      return line + delta;
    }
    if (hunk.oldLines === 0) {
      // A pure insertion sits after `oldStart`, so lines up to and including it are
      // unchanged by this hunk.
      if (line <= hunk.oldStart) {
        return line + delta;
      }
    } else if (line < hunk.oldStart) {
      return line + delta;
    }
    delta += hunk.newLines - hunk.oldLines;
  }
  return line + delta;
}
