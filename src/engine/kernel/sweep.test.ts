import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeFileSystem } from '@effect/platform-node';
import { it } from '@effect/vitest';
import { Effect, Layer } from 'effect';
import { afterEach, beforeEach, describe, expect } from 'vite-plus/test';

import { deactivateProject } from './projects.ts';
import { MANIFEST_FILE, sessionDir, sessionRelDir } from './receipts.ts';
import { sweepSessions } from './sweep.ts';

import { fakeGit, type FakeGit } from '../../../test/fakes/git.ts';
import { fakeNotifier, type FakeNotifier } from '../../../test/fakes/notifier.ts';
import { fakeRuntime } from '../../../test/fakes/runtime.ts';
import { fakeStack, seedProject } from '../../../test/fakes/stack.ts';
import { fakeTracker, type FakeTracker } from '../../../test/fakes/tracker.ts';
import { HomeService, homeLayout } from '../core/env.ts';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';

let root: string;
let sessionsRoot: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'seraphim-sweep-'));
  sessionsRoot = await mkdtemp(join(tmpdir(), 'seraphim-sweep-sessions-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(sessionsRoot, { recursive: true, force: true });
});

/** A pid that existed and is reaped — deterministically dead for liveness checks. */
function deadPid() {
  return spawnSync(process.execPath, ['-e', '']).pid;
}

/** Writes one receipt manifest directly — the sweep's input is the receipts tree, not a run. */
async function seedSession(input: {
  readonly repo: string;
  readonly issueNumber: number;
  readonly state: 'running' | 'completed' | 'failed' | 'cap-hit';
  readonly pid?: number | null;
  readonly recovered?: boolean;
  readonly turns?: readonly { readonly prompt: string }[];
  readonly transcriptBody?: string;
}) {
  const dir = sessionDir(
    sessionsRoot,
    sessionRelDir(input.repo, input.issueNumber, 1767225600000 + input.issueNumber),
  );
  await mkdir(dir, { recursive: true });

  const worktreePath = join(root, 'worktrees', input.repo, 'wt');
  const branch = `seraphim/${input.repo}/${input.issueNumber}-1`;

  const turns = (input.turns ?? []).map((turn, index) => ({
    index: index + 1,
    prompt: turn.prompt,
    agent: 'pi',
    model: 'test-model',
    exitState: 'completed' as const,
    startedAt: 0,
    endedAt: 0,
  }));

  await writeFile(
    join(dir, MANIFEST_FILE),
    JSON.stringify({
      repo: input.repo,
      issueNumber: input.issueNumber,
      flow: input.repo,
      agent: 'pi',
      model: 'test-model',
      state: input.state,
      branch,
      worktreePath,
      startedAt: 0,
      endedAt: input.state == 'running' ? null : 0,
      prUrl: null,
      capHit: null,
      caps: { maxTurns: 10, wallClockMs: 60000 },
      ...(input.pid === undefined ? {} : { pid: input.pid }),
      ...(input.recovered === undefined ? {} : { recovered: input.recovered }),
      turns,
    }),
  );

  if (input.transcriptBody != null) {
    await writeFile(join(dir, 'turn-1.transcript.md'), input.transcriptBody);
  }

  return { dir, worktreePath, branch };
}

/** Backdates a manifest's mtime past any staleness threshold the sweep could read. */
async function backdate(dir: string) {
  await utimes(join(dir, MANIFEST_FILE), 0, 0);
}

const readManifest = async (dir: string) =>
  JSON.parse(await readFile(join(dir, MANIFEST_FILE), 'utf8'));

/** The sweep's service stack over the shared fakes, with per-test overrides. */
function sweepLayer(git: FakeGit, tracker: FakeTracker, notifier: FakeNotifier) {
  return fakeStack(root, {
    sessionsRoot,
    overrides: { git, tracker, notifier, runtime: fakeRuntime() },
  });
}

describe('sweepSessions', () => {
  it.effect(
    'resumes a crashed running session on its own manifest with one recovery turn and no page',
    () =>
      Effect.gen(function* () {
        yield* Effect.promise(() => seedProject(root, 'demo'));
        const seeded = yield* Effect.promise(() =>
          seedSession({
            repo: 'demo',
            issueNumber: 1,
            state: 'running',
            pid: deadPid(),
            turns: [{ prompt: 'implement issue' }],
            transcriptBody: 'earlier work\nTRANSCRIPT-TAIL-MARKER\n',
          }),
        );

        const git = fakeGit('main', {
          status: '## main...origin/main\n M src/feature.ts\n',
          diff: 'diff --git a/src/feature.ts b/src/feature.ts\n+work in progress',
        });
        const tracker = fakeTracker();
        const notifier = fakeNotifier();

        const summary = yield* Effect.provide(sweepSessions(), sweepLayer(git, tracker, notifier));

        expect(summary).toEqual({ resumed: ['demo#1'], finalized: [] });

        const manifest = yield* Effect.promise(() => readManifest(seeded.dir));
        expect(manifest.state).toBe('running');
        expect(manifest.recovered).toBe(true);
        expect(manifest.pid).toBe(process.pid);
        expect(manifest.endedAt).toBeNull();
        expect(manifest.turns).toHaveLength(2);

        const recovery = manifest.turns[1];
        expect(recovery.index).toBe(2);
        expect(recovery.prompt).toContain('TRANSCRIPT-TAIL-MARKER');
        expect(recovery.prompt).toContain('M src/feature.ts');
        expect(recovery.prompt).toContain('+work in progress');
        expect(recovery.prompt).toContain('ctx.forge.push()');
        expect(recovery.prompt).toContain('openDraftPr');

        // The recovery turn's artifacts landed in the receipt directory.
        expect(
          yield* Effect.promise(() => readFile(join(seeded.dir, 'turn-2.json'), 'utf8')),
        ).toContain('"prompt"');
        expect(
          yield* Effect.promise(() => readFile(join(seeded.dir, 'turn-2.transcript.md'), 'utf8')),
        ).toContain('transcript of:');

        // Silent self-heal: no operator page, no claim release.
        expect(notifier.events).toEqual([]);
        expect(tracker.calls.released).toEqual([]);
      }),
  );

  it.effect(
    'finalizes an already-recovered crashed session failed, releases its claim, and pages',
    () =>
      Effect.gen(function* () {
        yield* Effect.promise(() => seedProject(root, 'demo'));
        const seeded = yield* Effect.promise(() =>
          seedSession({
            repo: 'demo',
            issueNumber: 1,
            state: 'running',
            pid: deadPid(),
            recovered: true,
            turns: [{ prompt: 'implement issue' }],
          }),
        );

        const git = fakeGit();
        const tracker = fakeTracker();
        const notifier = fakeNotifier();

        const summary = yield* Effect.provide(sweepSessions(), sweepLayer(git, tracker, notifier));

        expect(summary).toEqual({ resumed: [], finalized: ['demo#1'] });

        const manifest = yield* Effect.promise(() => readManifest(seeded.dir));
        expect(manifest.state).toBe('failed');
        expect(manifest.endedAt).not.toBeNull();
        expect(manifest.turns).toHaveLength(1);

        expect(notifier.events).toHaveLength(1);
        expect(notifier.events[0]?.event).toBe('failed');
        expect(notifier.events[0]?.repo).toBe('demo');
        expect(tracker.calls.released).toEqual(['demo#1']);
      }),
  );

  it.effect('finalizes failed even when the tracker does not support claim release', () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => seedProject(root, 'demo'));
      const seeded = yield* Effect.promise(() =>
        seedSession({
          repo: 'demo',
          issueNumber: 1,
          state: 'running',
          pid: deadPid(),
          recovered: true,
        }),
      );

      const git = fakeGit();
      // A tracker without `release` — the optional-contract case (#46).
      const tracker = fakeTracker();
      const { release: _release, ...withoutRelease } = tracker;
      const notifier = fakeNotifier();

      const summary = yield* Effect.provide(
        sweepSessions(),
        fakeStack(root, {
          sessionsRoot,
          overrides: { git, tracker: withoutRelease, notifier, runtime: fakeRuntime() },
        }),
      );

      expect(summary).toEqual({ resumed: [], finalized: ['demo#1'] });

      const manifest = yield* Effect.promise(() => readManifest(seeded.dir));
      expect(manifest.state).toBe('failed');
      expect(notifier.events.map((event) => event.event)).toEqual(['failed']);
    }),
  );

  it.effect(
    'stale manifests are crashed even without a recorded pid; fresh live ones are untouched',
    () =>
      Effect.gen(function* () {
        yield* Effect.promise(() => seedProject(root, 'demo'));
        const stale = yield* Effect.promise(() =>
          seedSession({ repo: 'demo', issueNumber: 1, state: 'running' }),
        );
        const fresh = yield* Effect.promise(() =>
          seedSession({
            repo: 'demo',
            issueNumber: 2,
            state: 'running',
            pid: process.pid,
            turns: [{ prompt: 'implement issue' }],
          }),
        );
        yield* Effect.promise(() => backdate(stale.dir));

        const git = fakeGit();
        const tracker = fakeTracker();
        const notifier = fakeNotifier();

        const summary = yield* Effect.provide(sweepSessions(), sweepLayer(git, tracker, notifier));

        expect(summary).toEqual({ resumed: ['demo#1'], finalized: [] });

        const staleManifest = yield* Effect.promise(() => readManifest(stale.dir));
        expect(staleManifest.state).toBe('running');
        expect(staleManifest.recovered).toBe(true);

        const freshManifest = yield* Effect.promise(() => readManifest(fresh.dir));
        expect(freshManifest.recovered).toBeUndefined();
        expect(freshManifest.turns).toHaveLength(1);
        expect(notifier.events).toEqual([]);
      }),
  );

  it.effect('terminal states and unregistered/deactivated repos are byte-untouched', () =>
    Effect.gen(function* () {
      yield* Effect.promise(() => seedProject(root, 'demo'));
      yield* Effect.promise(() => seedProject(root, 'inactive'));

      const completed = yield* Effect.promise(() =>
        seedSession({
          repo: 'demo',
          issueNumber: 1,
          state: 'completed',
          pid: deadPid(),
          turns: [{ prompt: 'done' }],
        }),
      );
      const failed = yield* Effect.promise(() =>
        seedSession({ repo: 'demo', issueNumber: 2, state: 'failed', pid: deadPid() }),
      );
      const capHit = yield* Effect.promise(() =>
        seedSession({ repo: 'demo', issueNumber: 3, state: 'cap-hit', pid: deadPid() }),
      );
      const unregistered = yield* Effect.promise(() =>
        seedSession({ repo: 'ghost', issueNumber: 4, state: 'running', pid: deadPid() }),
      );
      const deactivated = yield* Effect.promise(() =>
        seedSession({ repo: 'inactive', issueNumber: 5, state: 'running', pid: deadPid() }),
      );

      const git = fakeGit();
      const tracker = fakeTracker();
      const notifier = fakeNotifier();

      const sessions = [completed, failed, capHit, unregistered, deactivated];
      const before = yield* Effect.promise(() =>
        Promise.all(sessions.map((session) => readFile(join(session.dir, MANIFEST_FILE), 'utf8'))),
      );

      // Mark the inactive repo inactive in place, against the same home layout.
      yield* Effect.provide(
        deactivateProject('inactive'),
        Layer.mergeAll(Layer.succeed(HomeService, homeLayout(root)), NodeFileSystem.layer),
      );

      const summary = yield* Effect.provide(sweepSessions(), sweepLayer(git, tracker, notifier));

      expect(summary).toEqual({ resumed: [], finalized: [] });

      const after = yield* Effect.promise(() =>
        Promise.all(sessions.map((session) => readFile(join(session.dir, MANIFEST_FILE), 'utf8'))),
      );

      expect(after).toEqual(before);
      expect(notifier.events).toEqual([]);
      expect(tracker.calls.released).toEqual([]);
    }),
  );
});
