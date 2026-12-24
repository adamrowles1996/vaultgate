import { describe, expect, it } from 'vitest';

import { resultOf } from '../../../test-support/actions-fixtures.ts';
import {
  codeCaller,
  codeInvocation,
  createCodeHarness,
  createCodeTarget,
  search,
  SHA,
  sidecarResult,
} from '../../../test-support/code-connector.ts';

const FILES = { 'src/widget.ts': 'export function makeWidget() {}\n' };

async function harness() {
  const code = createCodeHarness({
    sidecar: { answer: () => [sidecarResult('widgets')], files: FILES },
  });
  await createCodeTarget(code, { policy: { content: ['code', 'docs'] } });
  await code.settle();
  return code;
}

function read(code: Awaited<ReturnType<typeof harness>>, toolArguments: { readonly ref?: string }) {
  return code.harness.engine.call(
    codeCaller(),
    codeInvocation('code_read', 'widgets', { file_path: 'src/widget.ts', ...toolArguments }),
  );
}

function builds(code: Awaited<ReturnType<typeof harness>>): readonly unknown[] {
  return code.sidecar.builds.map((build) => [build.spec.commit, build.spec.variants]);
}

const WHOLE = [SHA.main, [['code', 'docs']]];

describe('what a build makes for code_read (ACT-108)', () => {
  it('ACT-108 a read of a ref the call names extracts the snapshot and builds no index, and a later search uses that snapshot', async () => {
    const code = await harness();
    expect(resultOf(await read(code, { ref: 'v1.0' }))).toMatchObject({
      commit: SHA.tag,
      text: 'export function makeWidget() {}',
    });
    expect(builds(code)).toStrictEqual([WHOLE, [SHA.tag, []]]);
    const found = resultOf(
      await code.harness.engine.call(codeCaller(), search('widgets', { ref: 'v1.0' })),
    );
    expect(found['results']).toHaveLength(1);
    expect(code.sidecar.builds).toHaveLength(2);
  });

  it('ACT-108 a search of a ref the call names builds the index of its own selection', async () => {
    const code = await harness();
    await code.harness.engine.call(
      codeCaller(),
      search('widgets', { ref: 'v1.0', content: 'docs' }),
    );
    expect(builds(code)).toStrictEqual([WHOLE, [SHA.tag, [['docs']]]]);
  });

  it('ACT-108 a read of the configured ref still builds its index, for the searches that follow', async () => {
    const code = await harness();
    code.sidecar.snapshots.clear();
    await read(code, {});
    expect(builds(code)).toStrictEqual([WHOLE, WHOLE]);
  });
});
