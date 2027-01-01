import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  fileLineBlame,
  formatLineBlame,
  parseLinePorcelain,
} from '../src/git/fileHistory';
import { createTempRepo } from './helpers/tempRepo';

const SHA = 'acd20b7be0093bde6cbbf67a147cf52cf50cd66d';

const porcelain = (fields: {
  sha?: string;
  author?: string;
  time?: number;
  tz?: string;
  summary?: string;
}): string =>
  [
    `${fields.sha ?? SHA} 1 1 1`,
    `author ${fields.author ?? 'Ada'}`,
    'author-mail <ada@example.com>',
    `author-time ${fields.time ?? 1700000000}`,
    `author-tz ${fields.tz ?? '+0300'}`,
    'committer Ada',
    'committer-mail <ada@example.com>',
    `committer-time ${fields.time ?? 1700000000}`,
    `committer-tz ${fields.tz ?? '+0300'}`,
    `summary ${fields.summary ?? 'feat: subject'}`,
    'filename src/app.ts',
    '\tconst x = 1;',
  ].join('\n');

describe('the inline current-line blame', () => {
  it('reads the commit, author, author-local date and subject from porcelain', () => {
    assert.deepEqual(parseLinePorcelain(porcelain({})), {
      sha: SHA,
      author: 'Ada',
      authorEmail: 'ada@example.com',
      date: '2023-11-15',
      authorTimestamp: 1700000000000,
      summary: 'feat: subject',
      uncommitted: false,
    });
    assert.equal(
      parseLinePorcelain(porcelain({ tz: '-0500' }))?.date,
      '2023-11-14',
      'the date is the author local day, not UTC'
    );
  });

  it('marks a zero sha as a line that is not committed yet', () => {
    assert.deepEqual(parseLinePorcelain(porcelain({ sha: '0'.repeat(40) })), {
      sha: '',
      author: '',
      authorEmail: '',
      date: '',
      authorTimestamp: 0,
      summary: '',
      uncommitted: true,
    });
  });

  it('refuses output that is not a porcelain record', () => {
    assert.equal(parseLinePorcelain('fatal: no such path'), undefined);
  });

  it('formats a quiet comment of sha, author, date and subject', () => {
    assert.equal(
      formatLineBlame({
        sha: SHA,
        author: 'Ada',
        authorEmail: 'ada@example.com',
        date: '2023-11-15',
        authorTimestamp: 1700000000000,
        summary: 'feat: subject',
        uncommitted: false,
      }),
      'acd20b7b · Ada · 2023-11-15 · feat: subject'
    );
    assert.equal(
      formatLineBlame({
        sha: '',
        author: '',
        authorEmail: '',
        date: '',
        authorTimestamp: 0,
        summary: '',
        uncommitted: true,
      }),
      '— · не в коммите'
    );
  });

  it('blames one line of a real file and recognises a dirty line', async () => {
    const repo = createTempRepo({ commits: [{ 'file.txt': 'first\nsecond\n' }] });
    try {
      const sha = repo.git('rev-parse', 'HEAD').trim();
      const first = await fileLineBlame(repo.dir, 'file.txt', 1);
      assert.ok(first);
      assert.equal(first.sha, sha);
      assert.equal(first.author, 'Test');
      assert.equal(first.summary, 'commit');
      assert.equal(first.uncommitted, false);
      assert.match(first.date, /^\d{4}-\d{2}-\d{2}$/);

      repo.write('file.txt', 'first\nsecond changed\n');
      const dirty = await fileLineBlame(repo.dir, 'file.txt', 2);
      assert.equal(dirty?.uncommitted, true);
      assert.equal(await fileLineBlame(repo.dir, 'missing.txt', 1), undefined);
      assert.equal(await fileLineBlame(repo.dir, 'file.txt', 0), undefined);
    } finally {
      repo.dispose();
    }
  });
});
