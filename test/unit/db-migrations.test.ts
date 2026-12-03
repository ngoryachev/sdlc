import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb, MIGRATIONS, CURRENT_SCHEMA_VERSION } from '../../server/src/store/db.js';
import { tmpDir } from '../helpers.js';
import { Store } from '../../server/src/store/repo.js';
import type { Task } from '@sdlc/shared';

const dbFile = (prefix: string) => path.join(tmpDir(prefix), 'sdlc.db');

const read = <T>(file: string, fn: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(file);
  try { return fn(db); } finally { db.close(); }
};

const versions = (file: string): number[] =>
  read(file, (db) => (db.prepare('SELECT version FROM schema_version ORDER BY version').all() as { version: number }[]).map((r) => r.version));

const columns = (file: string, table: string): string[] =>
  read(file, (db) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((r) => r.name));

/** A DB as some older sdlc left it: `applied` migrations run, `rows` written to schema_version. */
const handBuiltDb = (file: string, applied: number, rows: number[]): void => {
  const db = new DatabaseSync(file);
  for (let i = 0; i < applied; i++) db.exec(MIGRATIONS[i]!);
  db.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)');
  for (const r of rows) db.prepare('INSERT INTO schema_version(version) VALUES (?)').run(r);
  db.close();
};

const blankTask = (id: string): Task => ({
  id, title: 'x', initialPrompt: 'p', refinedPrompt: null, repoPath: '/r', repoSlug: null,
  baseRemote: 'origin', baseBranch: 'main', branch: `sdlc/${id}`, worktreePath: '/w', pipelineName: 'auto',
  reviewMode: 'conceptual', postReview: false, status: 'created', totalCostUsd: 0, prUrl: null,
  prNumber: null, prFeedbackCursor: null, prHeadSha: null, reviewDecision: null, reviewDecisionSha: null, ownReview: null, ownReviewSha: null,
  modelOverrides: null, jiraKey: null, approveOnClean: true, autoAnswerReview: false, prAuthor: null, prFeedbackSeen: [], createdAt: '', updatedAt: '',
});

describe('openDb schema_version bookkeeping', () => {
  it('opens a fresh DB twice and keeps exactly one version row', () => {
    const file = dbFile('sdlc-db-fresh-');
    openDb(file).close();
    expect(versions(file)).toEqual([CURRENT_SCHEMA_VERSION]);

    expect(() => openDb(file).close()).not.toThrow();
    expect(versions(file)).toEqual([CURRENT_SCHEMA_VERSION]);
  });

  it('repairs a DB left with one row per applied migration', () => {
    const file = dbFile('sdlc-db-broken-');
    // What the old bug produced: every migration applied, but rows 1..N instead of a single row.
    const all = MIGRATIONS.map((_, i) => i + 1);
    handBuiltDb(file, MIGRATIONS.length, all);
    expect(versions(file)).toEqual(all);

    // No migration is re-run (that threw `duplicate column name: model_overrides`).
    expect(() => openDb(file).close()).not.toThrow();
    expect(versions(file)).toEqual([CURRENT_SCHEMA_VERSION]);
    expect(columns(file, 'tasks')).toContain('model_overrides');
    expect(columns(file, 'tasks')).toContain('pr_head_sha');
    expect(columns(file, 'tasks')).toContain('jira_key');
  });

  it('migrates a single-row DB that is behind forward to the latest version', () => {
    const file = dbFile('sdlc-db-old-');
    handBuiltDb(file, 1, [1]);
    expect(columns(file, 'tasks')).not.toContain('model_overrides');

    openDb(file).close();
    expect(versions(file)).toEqual([CURRENT_SCHEMA_VERSION]);
    expect(columns(file, 'tasks')).toContain('model_overrides');
    expect(columns(file, 'pipeline_runs')).toContain('return_to');
    expect(columns(file, 'phase_runs')).toContain('head_sha');
    expect(columns(file, 'tasks')).toContain('review_decision');
    expect(columns(file, 'tasks')).toContain('jira_key');
    expect(columns(file, 'tasks')).toContain('approve_on_clean');
  });

  it('migrates a DB from before the review decision columns and loads its old rows with no decision', () => {
    const file = dbFile('sdlc-db-pre-review-');
    const before = 3;                                     // migrations are append-only: 3 is the build before review_decision
    handBuiltDb(file, before, [before]);
    const old = new DatabaseSync(file);
    const now = new Date().toISOString();
    old.prepare(
      `INSERT INTO tasks (id, title, initial_prompt, repo_path, base_branch, branch, worktree_path, pipeline_name, status, pr_number, created_at, updated_at)
       VALUES ('t_old', 'x', 'p', '/r', 'main', 'b', '/w', 'auto', 'pr_open', 7, ?, ?)`,
    ).run(now, now);
    old.close();

    const db = openDb(file);
    try {
      expect(columns(file, 'tasks')).toContain('review_decision');
      expect(columns(file, 'tasks')).toContain('review_decision_sha');
      const t = new Store(db).getTask('t_old')!;
      expect(t).toMatchObject({ id: 't_old', status: 'pr_open', reviewDecision: null, reviewDecisionSha: null });
    } finally { db.close(); }
    expect(versions(file)).toEqual([CURRENT_SCHEMA_VERSION]);
  });

  it('migrates a DB left at the schema version before jira_key: the column is added, last, and the key persists', () => {
    const file = dbFile('sdlc-db-pre-jira-');
    const before = 4;                                     // the build that had review_decision but not jira_key yet
    handBuiltDb(file, before, [before]);
    expect(columns(file, 'tasks')).toContain('review_decision_sha');
    expect(columns(file, 'tasks')).not.toContain('jira_key');

    const db = openDb(file);
    try {
      // `insertTask` is positional, so each new column has to come last, in the order the migrations added them
      expect(columns(file, 'tasks').slice(-7)).toEqual(['jira_key', 'approve_on_clean', 'pr_author', 'pr_feedback_seen', 'auto_answer_review', 'own_review', 'own_review_sha']);
      const store = new Store(db);
      const now = new Date().toISOString();
      store.insertTask({ ...blankTask('t_j'), jiraKey: 'ABC-1', createdAt: now, updatedAt: now });
      expect(store.getTask('t_j')).toMatchObject({ id: 't_j', title: 'x', jiraKey: 'ABC-1' });
      const t = store.getTask('t_j')!;
      t.jiraKey = 'ABC-2'; store.updateTask(t);
      expect(store.getTask('t_j')!.jiraKey).toBe('ABC-2');
    } finally { db.close(); }
    expect(versions(file)).toEqual([CURRENT_SCHEMA_VERSION]);
  });

  it('migrates a broken multi-row DB that still has migrations pending', () => {
    const file = dbFile('sdlc-db-broken-old-');
    handBuiltDb(file, 2, [1, 2]);

    openDb(file).close();
    expect(versions(file)).toEqual([CURRENT_SCHEMA_VERSION]);
    expect(columns(file, 'phase_runs')).toContain('head_sha');
    expect(columns(file, 'tasks')).toContain('jira_key');
  });

  it('keeps existing rows when it repairs the version table', () => {
    const file = dbFile('sdlc-db-data-');
    const db = openDb(file);
    const now = new Date().toISOString();
    db.exec('DELETE FROM schema_version');
    for (const v of MIGRATIONS.map((_, i) => i + 1)) db.prepare('INSERT INTO schema_version(version) VALUES (?)').run(v);
    db.prepare(
      `INSERT INTO tasks (id, title, initial_prompt, repo_path, base_branch, branch, worktree_path, pipeline_name, status, created_at, updated_at)
       VALUES ('t_1', 'x', 'p', '/r', 'main', 'b', '/w', 'auto', 'created', ?, ?)`,
    ).run(now, now);
    db.close();

    openDb(file).close();
    expect(versions(file)).toEqual([CURRENT_SCHEMA_VERSION]);
    expect(read(file, (d) => d.prepare('SELECT id FROM tasks').all())).toEqual([{ id: 't_1' }]);
  });
});

describe('openDb schema_version bookkeeping, further cases', () => {
  it('leaves an in-memory DB at exactly one row too', () => {
    const db = openDb(':memory:');
    try {
      expect(db.prepare('SELECT version FROM schema_version').all()).toEqual([
        { version: CURRENT_SCHEMA_VERSION },
      ]);
    } finally { db.close(); }
  });

  it('stays at one row over repeated opens of an already repaired DB', () => {
    const file = dbFile('sdlc-db-repeat-');
    handBuiltDb(file, MIGRATIONS.length, MIGRATIONS.map((_, i) => i + 1));
    for (let i = 0; i < 3; i++) openDb(file).close();
    expect(versions(file)).toEqual([CURRENT_SCHEMA_VERSION]);
  });

  it('reads the highest version however the broken rows were ordered', () => {
    const file = dbFile('sdlc-db-scrambled-');
    // rowid order != version order: the old code read the first row, which is the point of MAX().
    handBuiltDb(file, MIGRATIONS.length, [MIGRATIONS.length, 1, 2]);
    openDb(file).close();
    expect(versions(file)).toEqual([CURRENT_SCHEMA_VERSION]);
    expect(columns(file, 'tasks')).toContain('model_overrides');
  });

  it('is a working store after the repair: rows can be written through every migrated table', () => {
    const file = dbFile('sdlc-db-store-');
    handBuiltDb(file, MIGRATIONS.length, MIGRATIONS.map((_, i) => i + 1));

    const db = openDb(file);
    try {
      const store = new Store(db);
      const now = new Date().toISOString();
      store.insertTask({
        id: 't_1', title: 'x', initialPrompt: 'p', refinedPrompt: null, repoPath: '/r', repoSlug: null,
        baseRemote: 'origin', baseBranch: 'main', branch: 'sdlc/t_1', worktreePath: '/w', pipelineName: 'auto',
        reviewMode: 'conceptual', postReview: false, status: 'created', totalCostUsd: 0, prUrl: null,
        prNumber: null, prFeedbackCursor: null, prHeadSha: null, reviewDecision: null, reviewDecisionSha: null, ownReview: null, ownReviewSha: null, modelOverrides: null, jiraKey: null, approveOnClean: true, autoAnswerReview: false, prAuthor: null, prFeedbackSeen: [],
        createdAt: now, updatedAt: now,
      });
      // Columns added by the later migrations must be writable, not just present.
      const t = store.getTask('t_1')!;
      t.modelOverrides = { implement: { model: 'opus' } };
      t.prHeadSha = 'deadbeef';
      t.reviewDecision = 'APPROVED'; t.reviewDecisionSha = 'cafe';
      t.jiraKey = 'ABC-1';
      t.approveOnClean = false;
      t.prAuthor = 'alice';
      t.prFeedbackSeen = ['review:1', 'comment:2'];
      t.autoAnswerReview = true;
      store.updateTask(t);
      expect(store.getTask('t_1')!.prHeadSha).toBe('deadbeef');
      expect(store.getTask('t_1')).toMatchObject({ reviewDecision: 'APPROVED', reviewDecisionSha: 'cafe', jiraKey: 'ABC-1', approveOnClean: false, autoAnswerReview: true, prAuthor: 'alice', prFeedbackSeen: ['review:1', 'comment:2'] });
      expect(store.getTask('t_1')!.modelOverrides).toEqual({ implement: { model: 'opus' } });
    } finally { db.close(); }
  });

  it('a task written before the approve_on_clean migration keeps approving a clean review', () => {
    const file = dbFile('sdlc-db-backfill-');
    const at = MIGRATIONS.findIndex((m) => m.includes('approve_on_clean'));   // found by content: later migrations are appended after it
    handBuiltDb(file, at, [at]);
    expect(columns(file, 'tasks')).not.toContain('approve_on_clean');
    const now = new Date().toISOString();
    read(file, (db) => db.prepare('INSERT INTO tasks (id,title,initial_prompt,repo_path,base_branch,branch,worktree_path,pipeline_name,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run('t_old', 'x', 'p', '/r', 'main', 'sdlc/t_old', '/w', 'standard', 'pr_open', now, now));

    const db = openDb(file);
    try {
      // the new column is backfilled with DEFAULT 1, so an existing task is not silently switched off
      expect(new Store(db).getTask('t_old')!.approveOnClean).toBe(true);
    } finally { db.close(); }
  });

  it('a task written before the pr_author migration loads with no author, and the column is added last', () => {
    const file = dbFile('sdlc-db-pr-author-');
    const at = MIGRATIONS.findIndex((m) => m.includes('pr_author'));   // found by content: later migrations are appended after it
    expect(at).toBeGreaterThan(0);
    handBuiltDb(file, at, [at]);
    expect(columns(file, 'tasks')).not.toContain('pr_author');
    const now = new Date().toISOString();
    read(file, (db) => db.prepare('INSERT INTO tasks (id,title,initial_prompt,repo_path,base_branch,branch,worktree_path,pipeline_name,status,pr_url,pr_number,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('t_old', 'x', 'p', '/r', 'main', 'feature', '/w', 'review-pr', 'pr_open', 'https://github.com/o/r/pull/7', 7, now, now));

    const db = openDb(file);
    try {
      expect(columns(file, 'tasks').slice(-5)).toEqual(['pr_author', 'pr_feedback_seen', 'auto_answer_review', 'own_review', 'own_review_sha']);
      const store = new Store(db);
      expect(store.getTask('t_old')).toMatchObject({ prNumber: 7, prAuthor: null });
      // a new row goes through the positional insert with the column last
      store.insertTask({ ...blankTask('t_new'), prAuthor: 'bob', createdAt: now, updatedAt: now });
      expect(store.getTask('t_new')!.prAuthor).toBe('bob');
    } finally { db.close(); }
    expect(versions(file)).toEqual([CURRENT_SCHEMA_VERSION]);
  });

  it('a task written before the pr_feedback_seen migration loads with an empty seen set, and the column is added last', () => {
    const file = dbFile('sdlc-db-pr-feedback-seen-');
    const at = MIGRATIONS.findIndex((m) => m.includes('pr_feedback_seen'));   // found by content: later migrations are appended after it
    expect(at).toBeGreaterThan(0);
    handBuiltDb(file, at, [at]);
    expect(columns(file, 'tasks')).toContain('pr_author');
    expect(columns(file, 'tasks')).not.toContain('pr_feedback_seen');
    const now = new Date().toISOString();
    read(file, (db) => db.prepare('INSERT INTO tasks (id,title,initial_prompt,repo_path,base_branch,branch,worktree_path,pipeline_name,status,pr_url,pr_number,pr_feedback_cursor,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('t_old', 'x', 'p', '/r', 'main', 'sdlc/t_old', '/w', 'auto', 'pr_open', 'https://github.com/o/r/pull/7', 7, 'comment:2', now, now));

    const db = openDb(file);
    try {
      expect(columns(file, 'tasks').slice(-4)).toEqual(['pr_feedback_seen', 'auto_answer_review', 'own_review', 'own_review_sha']);
      const store = new Store(db);
      // NULL reads as an empty set; the legacy cursor is still there for the engine to migrate
      expect(store.getTask('t_old')).toMatchObject({ prNumber: 7, prFeedbackCursor: 'comment:2', prFeedbackSeen: [] });
      // a new row goes through the positional insert with the column last, and the update writes it too
      store.insertTask({ ...blankTask('t_new'), prFeedbackSeen: ['a', 'b'], createdAt: now, updatedAt: now });
      expect(store.getTask('t_new')!.prFeedbackSeen).toEqual(['a', 'b']);
      const t = store.getTask('t_new')!;
      t.prFeedbackSeen = ['a', 'b', 'c']; store.updateTask(t);
      expect(store.getTask('t_new')!.prFeedbackSeen).toEqual(['a', 'b', 'c']);
    } finally { db.close(); }
    expect(versions(file)).toEqual([CURRENT_SCHEMA_VERSION]);
  });

  it('a task written before the auto_answer_review migration loads with the toggle off, and the column is added last', () => {
    const file = dbFile('sdlc-db-auto-answer-review-');
    const at = MIGRATIONS.findIndex((m) => m.includes('auto_answer_review'));   // found by content: later migrations are appended after it
    expect(at).toBeGreaterThan(0);
    handBuiltDb(file, at, [at]);
    expect(columns(file, 'tasks')).toContain('pr_feedback_seen');
    expect(columns(file, 'tasks')).not.toContain('auto_answer_review');
    const now = new Date().toISOString();
    read(file, (db) => db.prepare('INSERT INTO tasks (id,title,initial_prompt,repo_path,base_branch,branch,worktree_path,pipeline_name,status,pr_url,pr_number,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('t_old', 'x', 'p', '/r', 'main', 'feature', '/w', 'review-pr', 'pr_open', 'https://github.com/o/r/pull/7', 7, now, now));

    const db = openDb(file);
    try {
      const info = read(file, (d) => d.prepare('PRAGMA table_info(tasks)').all() as { name: string; dflt_value: string | null; notnull: number }[]);
      expect(info.find((c) => c.name === 'auto_answer_review')).toMatchObject({ name: 'auto_answer_review', dflt_value: '0', notnull: 1 });
      const store = new Store(db);
      // the column is backfilled with DEFAULT 0: an existing task keeps waiting for the human
      expect(store.getTask('t_old')).toMatchObject({ prNumber: 7, autoAnswerReview: false });
      // a new row goes through the positional insert with the column last, and the update writes it too
      store.insertTask({ ...blankTask('t_new'), autoAnswerReview: true, createdAt: now, updatedAt: now });
      expect(store.getTask('t_new')!.autoAnswerReview).toBe(true);
      const t = store.getTask('t_new')!;
      t.autoAnswerReview = false; store.updateTask(t);
      expect(store.getTask('t_new')!.autoAnswerReview).toBe(false);
    } finally { db.close(); }
    expect(versions(file)).toEqual([CURRENT_SCHEMA_VERSION]);
  });

  it('a task written before the own_review migration loads with no verdict, and the columns are added last', () => {
    const file = dbFile('sdlc-db-own-review-');
    const at = MIGRATIONS.findIndex((m) => m.includes('own_review'));   // found by content: later migrations are appended after it
    expect(at).toBeGreaterThan(0);
    handBuiltDb(file, at, [at]);
    expect(columns(file, 'tasks')).toContain('auto_answer_review');
    expect(columns(file, 'tasks')).not.toContain('own_review');
    expect(columns(file, 'tasks')).not.toContain('own_review_sha');
    const now = new Date().toISOString();
    read(file, (db) => db.prepare('INSERT INTO tasks (id,title,initial_prompt,repo_path,base_branch,branch,worktree_path,pipeline_name,status,pr_url,pr_number,review_decision,review_decision_sha,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('t_old', 'x', 'p', '/r', 'main', 'feature', '/w', 'review-pr', 'pr_open', 'https://github.com/o/r/pull/7', 7, 'APPROVED', 'cafe', now, now));

    const db = openDb(file);
    try {
      const info = read(file, (d) => d.prepare('PRAGMA table_info(tasks)').all() as { name: string; type: string; dflt_value: string | null; notnull: number }[]);
      expect(info.slice(-2)).toMatchObject([{ name: 'own_review', type: 'TEXT', dflt_value: null, notnull: 0 }, { name: 'own_review_sha', type: 'TEXT', dflt_value: null, notnull: 0 }]);
      const store = new Store(db);
      // NULL reads as no verdict; what the row already had is untouched
      expect(store.getTask('t_old')).toMatchObject({ prNumber: 7, ownReview: null, ownReviewSha: null, reviewDecision: 'APPROVED', reviewDecisionSha: 'cafe' });
      // a new row goes through the positional insert with the columns last, and the update writes them too
      store.insertTask({ ...blankTask('t_new'), ownReview: 'CHANGES_REQUESTED', ownReviewSha: 'beef', jiraKey: 'ABC-1', autoAnswerReview: true, createdAt: now, updatedAt: now });
      expect(store.getTask('t_new')).toMatchObject({ ownReview: 'CHANGES_REQUESTED', ownReviewSha: 'beef', jiraKey: 'ABC-1', autoAnswerReview: true, reviewDecision: null });
      const t = store.getTask('t_new')!;
      for (const [state, sha] of [['APPROVED', 'cafe'], ['COMMENTED', 'f00d'], [null, null]] as const) {
        t.ownReview = state; t.ownReviewSha = sha; store.updateTask(t);
        expect(store.getTask('t_new')).toMatchObject({ ownReview: state, ownReviewSha: sha });
      }
      // a state this build does not show (written by hand, or by a newer build) reads as no verdict instead of leaking into the chip
      db.prepare("UPDATE tasks SET own_review='DISMISSED', own_review_sha='cafe' WHERE id='t_new'").run();
      expect(store.getTask('t_new')).toMatchObject({ ownReview: null, ownReviewSha: 'cafe' });
    } finally { db.close(); }
    expect(versions(file)).toEqual([CURRENT_SCHEMA_VERSION]);
  });

  it('adds the automation ledger to a database written before it existed, keeping what was there', () => {
    const file = dbFile('sdlc-db-ledger-');
    const at = MIGRATIONS.findIndex((m) => m.includes('CREATE TABLE automation_ledger'));
    expect(at).toBeGreaterThan(0);
    handBuiltDb(file, at, [at]);
    const tables = () => read(file, (db) => (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name));
    expect(tables()).not.toContain('automation_ledger');
    const now = new Date().toISOString();
    read(file, (db) => db.prepare('INSERT INTO tasks (id,title,initial_prompt,repo_path,base_branch,branch,worktree_path,pipeline_name,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run('t_old', 'x', 'p', '/r', 'main', 'sdlc/t_old', '/w', 'review-pr', 'pr_open', now, now));

    const db = openDb(file);
    try {
      const store = new Store(db);
      expect(store.getTask('t_old')!.status).toBe('pr_open');
      expect(columns(file, 'automation_ledger')).toEqual(['automation', 'event_key', 'task_id', 'created_at']);
      expect(store.listLedger('team')).toEqual([]);
      expect(store.ledgerByTask('t_old')).toBeNull();

      store.insertLedger({ automation: 'team', eventKey: 'acme/a#1', taskId: 't_old', createdAt: '2026-01-01T00:00:00.000Z' });
      store.insertLedger({ automation: 'team', eventKey: 'acme/a#2', taskId: 't_2', createdAt: '2026-01-02T00:00:00.000Z' });
      store.insertLedger({ automation: 'other', eventKey: 'acme/a#1', taskId: 't_3', createdAt: '2026-01-03T00:00:00.000Z' });   // the same event under another rule is its own row
      expect(store.hasLedger('team', 'acme/a#1')).toBe(true);
      expect(store.hasLedger('team', 'acme/a#3')).toBe(false);
      expect(store.countLedger('team')).toBe(2);
      expect(store.listLedger('team').map((e) => e.eventKey)).toEqual(['acme/a#2', 'acme/a#1']);   // newest first
      expect(store.ledgerByTask('t_old')).toEqual({ automation: 'team', eventKey: 'acme/a#1', taskId: 't_old', createdAt: '2026-01-01T00:00:00.000Z' });

      // one row per rule and event, whatever task it would point at
      expect(() => store.insertLedger({ automation: 'team', eventKey: 'acme/a#1', taskId: 't_9', createdAt: now })).toThrow(/UNIQUE|constraint/i);
      expect(store.countLedger('team')).toBe(2);
    } finally { db.close(); }
    expect(versions(file)).toEqual([CURRENT_SCHEMA_VERSION]);
  });

  it('repairs while another connection has the DB open', () => {
    const file = dbFile('sdlc-db-concurrent-');
    handBuiltDb(file, MIGRATIONS.length, MIGRATIONS.map((_, i) => i + 1));

    const reader = new DatabaseSync(file);
    try {
      reader.prepare('SELECT COUNT(*) AS n FROM schema_version').get();
      expect(() => openDb(file).close()).not.toThrow();
      expect(reader.prepare('SELECT version FROM schema_version').all()).toEqual([
        { version: CURRENT_SCHEMA_VERSION },
      ]);
    } finally { reader.close(); }
  });

  it('does not re-run or rewrite anything for a DB newer than this build', () => {
    const file = dbFile('sdlc-db-ahead-');
    handBuiltDb(file, MIGRATIONS.length, [CURRENT_SCHEMA_VERSION + 5]);
    expect(() => openDb(file).close()).not.toThrow();
    expect(versions(file)).toEqual([CURRENT_SCHEMA_VERSION + 5]);
  });
});
