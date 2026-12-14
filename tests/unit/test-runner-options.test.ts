import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { join } from 'node:path';
import { evidenceFiles } from '../../scripts/lib/test-stage-policy.js';

it('keeps local validation separate from the dashboard and preserves both standard evidence paths', () => {
  const env = { FUSEBASE_TEST_ARTIFACT_DIR: 'qa' };
  expect(evidenceFiles('project', 'one', true, env)).toEqual({
    archive: join('qa', 'test-runs', 'one.json'), latest: undefined,
  });
  expect(evidenceFiles('project', 'two', true, {})).toEqual({
    archive: join('project', 'artifacts', 'test-runs', 'two.json'), latest: undefined,
  });
  expect(evidenceFiles('project', 'three', false, env)).toEqual({
    archive: join('project', '.cache', 'test-runs', 'three.json'),
    latest: join('project', '.cache', 'test-results.json'),
  });
});

it.each([
  [['--offlien'], 'Unknown test-runner option'],
  [['--offline', '--live-only'], 'Choose either'],
  [['--archive-only'], 'requires --offline'],
  [['--archive-only', '--live-only'], 'requires --offline'],
])('rejects unsafe test-runner options before loading credentials or running stages: %j', (args, message) => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/test-all.ts', ...args], {
    encoding: 'utf8', timeout: 10_000,
  });
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(message);
  expect(result.stdout).not.toMatch(/\[\d+\/\d+\]|1Password|Authenticated/);
});
