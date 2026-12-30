import { join, relative } from 'node:path';
import { Effect, FileSystem, Option, Result } from 'effect';

import { loadKernelConfig } from './config.ts';
import { pidAlive } from './lock.ts';
import { loadProject } from './projects.ts';
import {
  MANIFEST_FILE,
  listSessions,
  updateManifest,
  writeReceipt,
  type SessionListing,
  type Session,
  type Turn,
} from './receipts.ts';
import { AFK_PREAMBLE } from './session.ts';

import {
  describeError,
  type KernelConfigError,
  type ReceiptReadError,
  type ReceiptWriteError,
} from '../../lib/errors.ts';
import { now, toEpochMs } from '../../lib/time.ts';
import {
  type AgentRuntime,
  type Git,
  type Issue,
  type Notification,
  type Notifier,
  type Tracker,
} from '../core/contracts.ts';
import { HomeService } from '../core/env.ts';
import {
  AgentRuntimeService,
  GitService,
  NotifierService,
  TrackerService,
} from '../core/services.ts';

/**
 * The crash sweep (issue #46): lazy reconciliation inside `run` and `status` — no daemon.
 * A `running` session is crashed when its recorded pid is dead (lock.ts liveness semantics)
 * or its manifest mtime exceeds the kernel config's staleness threshold. A crashed session
 * is either resumed once on its own manifest (issue #47: one kernel-generated recovery turn)
 * or — when it already carries the recovery marker — finalized `failed` with its tracker
 * claim released when the adapter supports it. Terminal states and sessions of
 * unregistered/deactivated repos are untouched.
 */

/** The service stack the sweep resolves: the adapters it acts through plus the home layout. */
export type SweepServices =
  | TrackerService
  | GitService
  | AgentRuntimeService
  | NotifierService
  | HomeService
  | FileSystem.FileSystem;

/** Everything one sweep pass can fail with: the receipts and config edges it reads. */
export type SweepError = ReceiptReadError | ReceiptWriteError | KernelConfigError;

/** What one sweep pass did, keyed `repo#issue` — the operator-facing outcome, not internals. */
export type SweepSummary = {
  readonly resumed: readonly string[];
  readonly finalized: readonly string[];
};

function sessionKey(repo: string, issueNumber: number) {
  return `${repo}#${issueNumber}`;
}

/** Placeholder when a session has no per-turn transcript on disk. */
const NO_TRANSCRIPT = 'the session has no transcript on disk';

/**
 * The recovery turn's prompt content: one kernel-authored message (the one place the kernel
 * authors a prompt — spec Further Notes) that reconstructs the session's state from the
 * transcript tail and the worktree's git status/diff, and states the push-before-PR rule.
 */
function recoveryPrompt(tail: string, status: string, diff: string): string {
  return [
    'This session crashed mid-run and is being resumed on the same manifest. Continue the work where it left off.',
    '',
    '## Transcript tail (the runtime transcript, last lines)',
    '',
    tail,
    '',
    '## Worktree state (host git)',
    '',
    '$ git status',
    status,
    '',
    '$ git diff',
    diff,
    '',
    '## Continue',
    '',
    'Before calling openDraftPr, verify the branch is published with ctx.forge.push() — openDraftPr fails naturally on an unknown head when the branch was never pushed.',
  ].join('\n');
}

/** Fires the `failed` page for a finalized crashed session; a delivery failure is swallowed. */
function notifyFailed(notifier: Notifier, issue: Issue | null, repo: string, issueNumber: number) {
  const notification: Notification = {
    repo,
    issueNumber,
    event: 'failed',
    summary:
      `${repo}#${issueNumber} ${issue?.title ?? ''} — crashed again after its recovery attempt; ` +
      'session failed — human takeover required',
    target: null,
  };

  return notifier.notify(notification).pipe(Effect.ignore);
}

/** The newest per-turn runtime transcript's tail, or a placeholder when none exists. */
function transcriptTail(dir: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const entries = yield* Effect.option(fs.readDirectoryEntries(dir));

    if (Option.isNone(entries)) {
      return NO_TRANSCRIPT;
    }

    const indexes = entries.value
      .filter((entry) => /^turn-\d+\.transcript\.md$/.test(entry.name))
      .map((entry) => Number(/turn-(\d+)/.exec(entry.name)?.[1]))
      .filter((index) => Number.isFinite(index));

    const newest = Math.max(-1, ...indexes);
    if (newest < 0) {
      return NO_TRANSCRIPT;
    }

    const body = yield* Effect.option(fs.readFileString(join(dir, `turn-${newest}.transcript.md`)));

    return Option.isSome(body)
      ? body.value.trimEnd().split('\n').slice(-120).join('\n')
      : NO_TRANSCRIPT;
  });
}

/**
 * One sweep pass over every session receipt: detects crashed `running` sessions, resumes
 * each once (one recovery turn appended on its own manifest, silent), and finalizes the
 * already-recovered ones `failed` — endedAt, a `failed` page, and a claim release where the
 * tracker supports it (a release failure never fails the finalize).
 */
/**
 * What one crashed candidate becomes this pass: `resume` gives it its single recovery turn,
 * `finalize` ends the already-recovered one as `failed`.
 */
type Disposition = 'resume' | 'finalize';

/** The services a per-repo sweep acts through, resolved once per pass. */
type SweepContext = {
  readonly tracker: Tracker;
  readonly notifier: Notifier;
  readonly git: Git;
  readonly runtime: AgentRuntime;
  readonly staleCutoffMs: number;
};

/** Pure disposition decision: a recovered marker means the one recovery attempt was spent. */
function decideDisposition(manifest: Session): Disposition {
  return manifest.recovered == true ? 'finalize' : 'resume';
}

/**
 * Sweeps one active repo's crashed `running` candidates and returns their session keys,
 * split by disposition. Un-crashed sessions are skipped; the caller filters for repos that
 * exist and are active.
 */
function sweepRepo(
  ctx: SweepContext,
  sessionsRoot: string,
  repo: string,
  candidates: readonly SessionListing[],
): Effect.Effect<SweepSummary, SweepError, HomeService | FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const resumed: string[] = [];
    const finalized: string[] = [];

    for (const { manifest, dir } of candidates) {
      const crashed = yield* isCrashed(dir, manifest, ctx.staleCutoffMs);
      if (!crashed) {
        continue;
      }

      const relDir = relative(sessionsRoot, dir);
      const key = sessionKey(repo, manifest.issueNumber);
      const finalize = decideDisposition(manifest) === 'finalize';

      if (!finalize) {
        yield* resumeCrashed({ ...ctx, manifest, dir, relDir, pid: process.pid });
      } else {
        // Second crash of the same lifetime: finalize failed — no further recovery.
        yield* finalizeCrashed({
          tracker: ctx.tracker,
          notifier: ctx.notifier,
          repo,
          issueNumber: manifest.issueNumber,
        });
        yield* updateManifest(relDir, { ...manifest, state: 'failed', endedAt: now() });
      }

      if (finalize) {
        finalized.push(key);
      } else {
        resumed.push(key);
      }
    }

    return { resumed, finalized };
  });
}

/**
 * One sweep pass over every session receipt: detects crashed `running` sessions, resumes
 * each once (one recovery turn appended on its own manifest, silent), and finalizes the
 * already-recovered ones `failed` — endedAt, a `failed` page, and a claim release where the
 * tracker supports it (a release failure never fails the finalize).
 */
export function sweepSessions(): Effect.Effect<SweepSummary, SweepError, SweepServices> {
  return Effect.gen(function* () {
    const home = yield* HomeService;
    const config = yield* loadKernelConfig();
    const ctx: SweepContext = {
      tracker: yield* TrackerService,
      git: yield* GitService,
      runtime: yield* AgentRuntimeService,
      notifier: yield* NotifierService,
      staleCutoffMs: toEpochMs(now()) - config.crashStaleMs,
    };
    const listing = yield* listSessions();

    const resumed: string[] = [];
    const finalized: string[] = [];

    // Registered + active repos only: an unknown or deactivated repo's sessions are untouched.
    const repos = [...new Set(listing.sessions.map((entry) => entry.manifest.repo))];
    for (const repo of repos) {
      const project = yield* Effect.result(loadProject(repo));
      if (Result.isFailure(project) || project.success.state != 'active') {
        continue;
      }

      const candidates = listing.sessions.filter(
        (entry) => entry.manifest.repo === repo && entry.manifest.state == 'running',
      );

      const outcome = yield* sweepRepo(ctx, home.sessionsRoot, repo, candidates);
      resumed.push(...outcome.resumed);
      finalized.push(...outcome.finalized);
    }

    return { resumed, finalized };
  });
}

/** Crash = recorded pid dead (lock.ts semantics) or manifest mtime older than the cutoff. */
function isCrashed(dir: string, manifest: Session, staleCutoffMs: number) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const stat = yield* Effect.option(fs.stat(join(dir, MANIFEST_FILE)));

    // An unreadable mtime reads fresh — pid liveness alone decides, never a guess.
    const mtime = Option.isSome(stat) ? Option.getOrUndefined(stat.value.mtime) : undefined;
    const mtimeMs = mtime?.getTime() ?? Number.POSITIVE_INFINITY;
    const stale = mtimeMs < staleCutoffMs;
    const pidDead = manifest.pid != null && !pidAlive(manifest.pid);

    return stale || pidDead;
  });
}

/**
 * Resumes a crashed session on its own manifest: appends exactly one kernel-generated
 * recovery turn (transcript tail + host git status/diff + the push-before-PR instruction),
 * marks the manifest recovered, and re-records the live executor pid. Silent — a self-heal
 * that never reaches a terminal state never pages the operator. A runtime-level crash of
 * the recovery turn itself finalizes the session failed like any other turn failure.
 */
function resumeCrashed(input: {
  readonly git: Git;
  readonly runtime: AgentRuntime;
  readonly manifest: Session;
  readonly dir: string;
  readonly relDir: string;
  readonly pid: number;
}) {
  return Effect.gen(function* () {
    const { git, runtime, manifest, dir, relDir, pid } = input;

    const tail = yield* transcriptTail(dir);
    const status = yield* Effect.result(git.worktreeStatus(manifest.worktreePath));
    const diff = yield* Effect.result(git.worktreeDiff(manifest.worktreePath));

    const prompt = recoveryPrompt(
      tail,
      Result.isSuccess(status)
        ? status.success
        : `git status failed: ${describeError(status.failure)}`,
      Result.isSuccess(diff) ? diff.success : `git diff failed: ${describeError(diff.failure)}`,
    );

    const startedAt = now();
    const outcome = yield* Effect.result(
      runtime.run({
        repo: manifest.repo,
        cwd: manifest.worktreePath,
        prompt: `${AFK_PREAMBLE}\n\n${prompt}`,
        model: manifest.model,
      }),
    );
    const endedAt = now();

    const turn: Turn = {
      index: manifest.turns.length + 1,
      prompt,
      agent: manifest.agent,
      model: manifest.model,
      // A runtime crash records the failed turn it became — the receipt keeps every attempt.
      exitState: Result.isSuccess(outcome) ? outcome.success.exitState : 'failed',
      startedAt,
      endedAt,
    };
    const transcriptBody = Result.isSuccess(outcome)
      ? outcome.success.transcript
      : describeError(outcome.failure);
    const turns = [...manifest.turns, turn];

    // A runtime-level crash of the recovery turn itself is a real failure path: the session
    // stops for human takeover like any other failure — `failed`, paged, still recovered-
    // marked so a later sweep never re-attempts.
    if (Result.isFailure(outcome)) {
      yield* updateManifest(relDir, { ...manifest, state: 'failed', endedAt, turns });
      yield* writeReceipt(
        relDir,
        { ...manifest, state: 'failed', endedAt, turns },
        [turn],
        [],
        [{ name: `turn-${turn.index}.transcript.md`, body: transcriptBody }],
      );

      return;
    }

    yield* writeReceipt(
      relDir,
      { ...manifest, recovered: true, pid, turns },
      [turn],
      [],
      [{ name: `turn-${turn.index}.transcript.md`, body: transcriptBody }],
    );
  });
}

/**
 * Finalizes one crashed, already-recovered session: the `failed` page and a claim release
 * when the tracker supports it. The get/release/notify failures never fail the finalize —
 * the manifest write at the call site is the source of truth.
 */
function finalizeCrashed(input: {
  readonly tracker: Tracker;
  readonly notifier: Notifier;
  readonly repo: string;
  readonly issueNumber: number;
}) {
  return Effect.gen(function* () {
    const { tracker, notifier, repo, issueNumber } = input;

    const issue = yield* Effect.result(tracker.getIssue(repo, issueNumber));
    const resolved = Result.isSuccess(issue) ? issue.success : null;

    yield* notifyFailed(notifier, resolved, repo, issueNumber);

    if (resolved != null && tracker.release != null) {
      yield* Effect.ignore(tracker.release(resolved));
    }
  });
}
