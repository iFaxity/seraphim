import { Effect, Layer } from 'effect';

import { type Git } from '../../src/engine/core/contracts.ts';
import { GitService } from '../../src/engine/core/services.ts';

/**
 * Hand-written fake for the git contract (ADR-0002 keeps fakes engine-side): records clones,
 * worktrees, prunes, and branch deletes, so tests assert behavior a user observes —
 * worktree branches created — never kernel internals (spec: Testing Decisions).
 */
export type FakeGit = Git & {
  readonly clones: { readonly path: string; readonly url: string }[];
  readonly statuses: readonly string[];
  readonly diffs: readonly string[];
  readonly worktrees: {
    readonly branch: string;
    readonly baseBranch: string;
    readonly path: string;
  }[];
  readonly removedWorktrees: readonly string[];
  readonly removedBranches: readonly string[];
  readonly pushed: { readonly repoPath: string; readonly branch: string }[];
};

export function fakeGit(
  defaultBranch = 'main',
  outputs: { readonly status?: string; readonly diff?: string } = {},
): FakeGit {
  const clones: FakeGit['clones'] = [];
  const statuses: string[] = [];
  const diffs: string[] = [];
  const worktrees: FakeGit['worktrees'] = [];
  const removedWorktrees: string[] = [];
  const removedBranches: string[] = [];
  const pushed: FakeGit['pushed'] = [];

  return {
    clones,
    worktrees,
    removedWorktrees,
    removedBranches,
    pushed,
    defaultBranch: () => Effect.succeed(defaultBranch),
    cloneIfMissing: (path, url) => {
      clones.push({ path, url });

      return Effect.void;
    },
    pull: () => Effect.void,
    createWorktree: (input) => {
      worktrees.push({ branch: input.branch, baseBranch: input.baseBranch, path: input.path });

      return Effect.void;
    },
    removeWorktree: (input) => {
      removedWorktrees.push(input.path);

      return Effect.void;
    },
    deleteBranch: (input) => {
      removedBranches.push(input.branch);

      return Effect.void;
    },
    probeRemote: () => Effect.void,
    push: (input) => {
      pushed.push(input);

      return Effect.void;
    },
    worktreeStatus: (path) => {
      statuses.push(path);

      return Effect.succeed(outputs.status ?? '## main...origin/main\n M session.ts\n');
    },
    worktreeDiff: (path) => {
      diffs.push(path);

      return Effect.succeed(outputs.diff ?? 'diff --git a/session.ts b/session.ts');
    },
    statuses,
    diffs,
  } satisfies FakeGit;
}

/** Test wiring: a fresh recording fake per layer build, so cases never share the recordings. */
export const FakeGit = {
  layer: (defaultBranch = 'main'): Layer.Layer<GitService> =>
    Layer.effect(
      GitService,
      Effect.sync(() => fakeGit(defaultBranch)),
    ),
};
