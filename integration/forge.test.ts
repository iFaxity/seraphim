import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { NodeChildProcessSpawner, NodeFileSystem } from '@effect/platform-node';
import { Effect, Layer, Path } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';

import { GitService, TrackerService } from '../src/engine/core/services.ts';
import { apiLayer, GithubToken } from '../src/engine/forges/github-api.ts';
import { trackerLayer } from '../src/engine/forges/github-tracker.ts';
import { gitLayer } from '../src/engine/kernel/git.ts';
import { UnavailableError } from '../src/lib/errors.ts';
import { mkdtemp, rm } from 'node:fs/promises';

/**
 * Real-forge verification against the GitHub API, included only by the integration tier
 * config (`test:integration`): proves the fakes cannot — the production branch-publication
 * round-trip. The host-side push runs through the same adapter the kernel's `ctx.forge.push()`
 * binds (`gitLayer`'s `Git.push`, the spawn session.ts:437 forwards), and the PR opens
 * through the real `trackerLayer` adapter over the real REST transport (`apiLayer` +
 * `FetchHttpClient`) with the token wired exactly as the composition root does
 * (`Layer.succeed(GithubToken, …)`, src/main.ts:74). No model calls, no Docker.
 *
 * The scratch repo is created per run under the authenticated owner with a deterministic
 * name (`seraphim-forge-verify-<pid>`) and deleted in `afterAll`; git pushes to it use the
 * token directly in the remote URL, so no global git/gh credential state is touched.
 */

const run = promisify(execFile);

let token = process.env['GH_TOKEN'];

if (token == null || token === '') {
  try {
    token = (await run('gh', ['auth', 'token'])).stdout.trim() || undefined;
  } catch {
    token = undefined;
  }
}

const githubTokenAvailable = token != null && token !== '';

describe.skipIf(!githubTokenAvailable)('real forge round-trip (GitHub API)', () => {
  const repoName = `seraphim-forge-verify-${process.pid}`;
  let owner = '';
  let repoSlug = '';
  let cloneDir = '';
  const branch = 'seraphim/forge-verify';
  let prNumber: number | null = null;
  let prOpen = false;

  /**
   * The adapter stack under test, built once: the git adapter (host-side push) and the
   * tracker adapter (REST), each with its platform/token deps provided exactly as the
   * composition root wires them (src/main.ts:71-87).
   */
  const platform = Layer.mergeAll(
    NodeFileSystem.layer,
    NodeChildProcessSpawner.layer.pipe(
      Layer.provide(Layer.mergeAll(NodeFileSystem.layer, Path.layer)),
    ),
  );

  const services = Layer.mergeAll(
    Layer.provide(gitLayer, platform),
    Layer.provide(trackerLayer, Layer.provide(apiLayer, Layer.succeed(GithubToken, token ?? ''))),
  );

  /**
   * Runs one contract operation against the real adapter stack, failures as rejections
   * (the typed adapter errors themselves, `Effect.runPromise`'s rejection contract).
   */
  function runWith<A, E>(effect: Effect.Effect<A, E, TrackerService | GitService>): Promise<A> {
    return Effect.runPromise(Effect.provide(effect, services));
  }

  beforeAll(async () => {
    owner = (await run('gh', ['api', 'user', '--jq', '.login'])).stdout.trim();
    repoSlug = `${owner}/${repoName}`;
    await run('gh', ['repo', 'create', repoName, '--private']);

    // The brand-new repo can briefly 404 on the API while GitHub propagates it; poll the
    // default-branch name instead of assuming `main` (a forking default is environment-owned).
    let defaultBranch = '';

    for (let attempt = 0; attempt < 10 && defaultBranch === ''; attempt++) {
      // Real wall-clock wait: we are polling a remote GitHub-side propagation delay, a
      // condition only the actual platform clock can surface — fake timers cannot help.
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }

      try {
        defaultBranch = (
          await run('gh', ['api', `repos/${repoSlug}`, '--jq', '.default_branch'])
        ).stdout.trim();
      } catch {
        // Not propagated yet; keep polling.
      }
    }

    expect(defaultBranch).not.toBe('');

    cloneDir = await mkdtemp(join(tmpdir(), 'seraphim-forge-verify-'));
    await run('git', [
      'clone',
      `https://x-access-token:${token}@github.com/${repoSlug}.git`,
      cloneDir,
    ]);
    await run('git', [
      '-C',
      cloneDir,
      'config',
      'user.email',
      'seraphim-forge-verify@example.invalid',
    ]);
    await run('git', ['-C', cloneDir, 'config', 'user.name', 'seraphim forge verify']);

    // Seed the base commit locally on the repo's initial branch (whatever its name), push
    // it, then come back to the base for the work branch.
    await run('git', ['-C', cloneDir, 'checkout', '-B', defaultBranch]);
    await run('git', [
      '-C',
      cloneDir,
      'commit',
      '--allow-empty',
      '-m',
      'chore: base for forge verification',
    ]);
    await run('git', ['-C', cloneDir, 'push', '-u', 'origin', defaultBranch]);
    await run('git', ['-C', cloneDir, 'switch', '-c', branch]);
    await run('git', [
      '-C',
      cloneDir,
      'commit',
      '--allow-empty',
      '-m',
      'feat: forge verification commit',
    ]);
  }, 120_000);

  afterAll(async () => {
    // Cleanup contract: close any PR we opened, then delete the scratch repo. Token scopes
    // rarely include `delete_repo` — when deletion is refused the PR is closed instead and
    // the leftover repo is named here so a human can remove it once.
    let note = '';

    if (prOpen && prNumber != null) {
      try {
        await run('gh', [
          'pr',
          'close',
          String(prNumber),
          '--repo',
          repoSlug,
          '--comment',
          'seraphim verification run finished',
        ]);
      } catch (error) {
        note = `could not close PR #${prNumber}: ${error}`;
      }
    }

    if (repoSlug !== '') {
      try {
        await run('gh', ['repo', 'delete', repoSlug, '--yes']);
      } catch (error) {
        note = `${note}could not delete ${repoSlug} (token likely lacks delete_repo scope; delete it manually): ${error}`;
      }
    }

    if (note !== '') {
      console.warn(`[seraphim forge verify] cleanup note: ${note}`);
    }

    if (cloneDir !== '') {
      await rm(cloneDir, { recursive: true, force: true });
    }
  }, 120_000);

  it(
    'pushes a session branch host-side and opens a real draft PR',
    { timeout: 300_000 },
    async () => {
      // The session branch (created in `beforeAll`) exists locally only — the adapter's
      // push is its sole publication.
      // The host-side push runs through the production `Git` adapter — the same call the
      // kernel's `ctx.forge.push()` closure forwards (session.ts:442).
      await runWith(Effect.flatMap(GitService, (git) => git.push({ repoPath: cloneDir, branch })));

      const issue = {
        repo: repoSlug,
        number: 1,
        title: 'forge verification issue',
        body: 'Closes the forge-verification scratch issue.',
        labels: [],
        blockedBy: [],
      } as const;

      const pr = await runWith(
        Effect.flatMap(TrackerService, (tracker) =>
          tracker.openDraftPr({
            repo: repoSlug,
            issue,
            branch,
            title: 'feat: forge verification',
            body: 'Closes the scratch verification issue.',
          }),
        ),
      );

      expect(pr.state).toBe('draft');
      expect(pr.url).toContain(`/${repoName}/pull/`);

      // Independent confirmation from the forge: the PR exists and is a draft.
      const view = await run('gh', [
        'pr',
        'view',
        String(pr.number),
        '--repo',
        repoSlug,
        '--json',
        'isDraft,state,number',
      ]);
      const fields = JSON.parse(view.stdout) as { isDraft: boolean; state: string; number: number };

      expect(fields.number).toBe(pr.number);
      expect(fields.state).toBe('OPEN');
      expect(fields.isDraft).toBe(true);

      prNumber = pr.number;
      prOpen = true;
    },
  );

  it(
    'fails openDraftPr with a forge-native error for a never-pushed branch',
    { timeout: 300_000 },
    async () => {
      const issue = {
        repo: repoSlug,
        number: 1,
        title: 'forge verification issue',
        body: '',
        labels: [],
        blockedBy: [],
      } as const;

      let caught: unknown;

      try {
        await runWith(
          Effect.flatMap(TrackerService, (tracker) =>
            tracker.openDraftPr({
              repo: repoSlug,
              issue,
              branch: 'seraphim/never-pushed',
              title: 'feat: no head behind this branch',
              body: '',
            }),
          ),
        );
      } catch (error) {
        caught = error;
      }

      // No adapter pre-check: the create reaches the forge, which refuses the unknown head
      // (HTTP 422), and the adapter's one mapping types it as the forge's UnavailableError.
      expect(caught).toBeInstanceOf(UnavailableError);
    },
  );
});
