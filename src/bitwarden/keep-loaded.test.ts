import { describe, expect, it } from 'vitest';

import { FakeBwServe } from '../test-support/fake-bw-serve.ts';
import { FIXTURE_IDS } from '../test-support/fake-vault-fixture.ts';
import { captureLogger } from '../test-support/logging.ts';
import { ManualClock } from '../test-support/manual-clock.ts';
import { harnessConfig, SupervisorHarness } from '../test-support/supervisor-harness.ts';

import { BwServeApi, type FetchFunction } from './api.ts';
import {
  KEEP_LOADED_INTERVAL_MS,
  KEEP_LOADED_MAX_RETRY_MS,
  KEEP_LOADED_RETRY_MS,
  KeepLoaded,
} from './keep-loaded.ts';
import { BwServeVaultClient } from './vault-client.ts';

const NOTE = FIXTURE_IDS.secureNote;
const USERNAME = `/object/username/${NOTE}`;
const STARTED = 'keeping the vault loaded';
const FAILED = 'keeping the vault loaded failed; retrying';
const UNSUITABLE =
  'the keep-loaded item is not a live item without a username; not keeping the vault loaded';

interface Rig {
  readonly fake: FakeBwServe;
  readonly clock: ManualClock;
  readonly keepLoaded: KeepLoaded;
  readonly messages: () => unknown[];
  /**
  Rounds that got as far as asking for the username.
  */
  readonly rounds: () => number;
}

function rig(itemId: string = NOTE, wrap?: (fake: FakeBwServe) => FetchFunction): Rig {
  const fake = new FakeBwServe();
  const clock = new ManualClock();
  const logs = captureLogger();
  const api = new BwServeApi(() => 'http://127.0.0.1:4242', wrap?.(fake) ?? fake.fetch, clock);
  const client = new BwServeVaultClient({ api, clock });
  return {
    fake,
    clock,
    keepLoaded: new KeepLoaded({ api, client, clock, logger: logs.logger, itemId }),
    messages: () => logs.lines().map((line) => line['msg']),
    rounds: () => fake.requestsTo(USERNAME).length,
  };
}

describe('KeepLoaded', () => {
  it('VAULT-22 reads the item once, then repeats two calls that hand nothing back', async () => {
    const { fake, clock, keepLoaded, messages, rounds } = rig();
    const answers: unknown[] = [];
    keepLoaded.start();
    await clock.advance(4 * KEEP_LOADED_INTERVAL_MS);
    expect(rounds()).toBe(3);
    expect(fake.requestsTo(`/object/item/${NOTE}`)).toHaveLength(1);
    const [, search, username] = fake.requests;
    expect(search?.path).toMatch(/^\/list\/object\/items\?search=[0-9a-f-]{36}$/);
    expect(username?.path).toBe(USERNAME);
    for (const request of [search, username]) {
      const response = await fake.fetch(`http://127.0.0.1:4242${request?.path ?? ''}`);
      answers.push(await response.json());
    }
    expect(answers).toStrictEqual([
      { success: true, data: { object: 'list', data: [] } },
      { success: false, message: 'Not found.' },
    ]);
    expect(messages()).toStrictEqual([STARTED]);
  });

  it('VAULT-22 starts the next round only once the last has ended', async () => {
    const gate = Promise.withResolvers<undefined>();
    const { fake, clock, keepLoaded, rounds } = rig(NOTE, (inner) => async (input, init) => {
      const response = await inner.fetch(input, init);
      if (new URL(input).pathname === USERNAME) {
        await gate.promise;
      }
      return response;
    });
    keepLoaded.start();
    await clock.advance(20 * KEEP_LOADED_INTERVAL_MS);
    expect(rounds()).toBe(1);
    expect(fake.requests).toHaveLength(3);
    gate.resolve(undefined);
    await clock.advance(KEEP_LOADED_INTERVAL_MS);
    expect(rounds()).toBe(2);
  });

  it('VAULT-22 backs off while the vault is locked, warns once and recovers', async () => {
    const { fake, clock, keepLoaded, messages, rounds } = rig();
    keepLoaded.start();
    await clock.advance(2 * KEEP_LOADED_INTERVAL_MS);
    expect(rounds()).toBe(1);
    fake.state = 'locked';
    const before = fake.requests.length;
    await clock.advance(KEEP_LOADED_INTERVAL_MS + 63 * KEEP_LOADED_RETRY_MS);
    // At once, then after 1, 2, 4, 8, 16 and 32 seconds.
    expect(fake.requests.length - before).toBe(7);
    await clock.advance(3 * KEEP_LOADED_MAX_RETRY_MS);
    expect(fake.requests.length - before).toBe(10);
    expect(messages()).toStrictEqual([STARTED, FAILED]);
    fake.state = 'unlocked';
    await clock.advance(KEEP_LOADED_MAX_RETRY_MS + 2 * KEEP_LOADED_INTERVAL_MS);
    expect(rounds()).toBe(4);
  });

  it('VAULT-22 backs off when only the username call fails', async () => {
    const { fake, clock, keepLoaded, messages } = rig();
    fake.override('GET', USERNAME, 'not json');
    keepLoaded.start();
    await clock.advance(2 * KEEP_LOADED_INTERVAL_MS + KEEP_LOADED_RETRY_MS);
    expect(fake.requestsTo(USERNAME)).toHaveLength(2);
    expect(messages()).toStrictEqual([STARTED, FAILED]);
  });

  it('VAULT-22 retries the first read of the item while the vault does not answer', async () => {
    const { fake, clock, keepLoaded, messages, rounds } = rig();
    fake.state = 'locked';
    keepLoaded.start();
    await clock.advance(KEEP_LOADED_INTERVAL_MS);
    fake.state = 'unlocked';
    await clock.advance(KEEP_LOADED_RETRY_MS + KEEP_LOADED_INTERVAL_MS);
    expect(messages()).toStrictEqual([FAILED, STARTED]);
    expect(rounds()).toBe(1);
  });

  it.each([
    ['a login', FIXTURE_IDS.login],
    ['an item in the bin', FIXTURE_IDS.trashedLogin],
    ['an item that does not exist', '00000000-0000-4000-8000-000000000000'],
  ])('VAULT-22 does not start with %s', async (_, itemId) => {
    const { fake, clock, keepLoaded, messages } = rig(itemId);
    keepLoaded.start();
    await clock.advance(10 * KEEP_LOADED_INTERVAL_MS);
    expect(fake.requests).toHaveLength(1);
    expect(clock.pending()).toBe(0);
    expect(messages()).toStrictEqual([UNSUITABLE]);
  });

  it('VAULT-22 does not start with a non-login in the bin', async () => {
    const { fake, clock, keepLoaded, messages } = rig();
    fake.items.set(NOTE, { ...fake.items.get(NOTE), deletedDate: '2026-09-10T12:00:00.000Z' });
    keepLoaded.start();
    await clock.advance(KEEP_LOADED_INTERVAL_MS);
    expect(messages()).toStrictEqual([UNSUITABLE]);
  });

  it('VAULT-22 stops for good if the item ever answers with a username', async () => {
    const { fake, clock, keepLoaded, messages } = rig();
    fake.override('GET', USERNAME, { success: true, data: { object: 'string', data: 'alice' } });
    keepLoaded.start();
    await clock.advance(10 * KEEP_LOADED_INTERVAL_MS);
    expect(fake.requestsTo(USERNAME)).toHaveLength(1);
    expect(messages()).toStrictEqual([STARTED, UNSUITABLE]);
  });

  it('VAULT-22 lets a round in flight finish after stop and starts nothing more', async () => {
    const gate = Promise.withResolvers<undefined>();
    const { fake, clock, keepLoaded, messages } = rig(NOTE, (inner) => async (input, init) => {
      const response = await inner.fetch(input, init);
      await gate.promise;
      return response;
    });
    keepLoaded.start();
    await clock.advance(KEEP_LOADED_INTERVAL_MS);
    keepLoaded.stop();
    gate.resolve(undefined);
    await clock.advance(10 * KEEP_LOADED_INTERVAL_MS);
    expect(fake.requests).toHaveLength(1);
    expect(clock.pending()).toBe(0);
    expect(messages()).toStrictEqual([]);
  });
});

describe('startVaultSupervisor keeping the vault loaded (VAULT-22)', () => {
  it('is off without the setting', async () => {
    const harness = new SupervisorHarness();
    const supervisor = harness.start();
    await harness.until(() => supervisor.isReady());
    await harness.clock.advance(10 * KEEP_LOADED_INTERVAL_MS);
    expect(harness.messages()).not.toContain(STARTED);
    expect(harness.fake.requests.some(({ path }) => path.startsWith('/list/'))).toBe(false);
    await supervisor.stop();
  });

  it('runs from ready until shutdown when an item is set', async () => {
    const harness = new SupervisorHarness({
      config: harnessConfig({ VAULTGATE_BW_KEEP_LOADED_ITEM: NOTE }),
    });
    const supervisor = harness.start();
    await harness.until(() => supervisor.isReady());
    await harness.clock.advance(3 * KEEP_LOADED_INTERVAL_MS);
    expect(harness.messages()).toContain(STARTED);
    expect(harness.fake.requestsTo(USERNAME)).toHaveLength(2);
    await supervisor.stop();
    await harness.clock.advance(10 * KEEP_LOADED_INTERVAL_MS);
    expect(harness.fake.requestsTo(USERNAME)).toHaveLength(2);
  });
});
