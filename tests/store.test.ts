import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ResultLifecycle } from '../src/lifecycle.js';
import { TelegramDelivery } from '../src/telegram.js';
import { IdempotencyConflict, InteractionNotFound, InteractionStore } from '../src/store.js';
import type { SubmissionRequest } from '../src/store.js';

const DAY = 24 * 60 * 60 * 1_000;

const request = (key: string, title = 'Review'): SubmissionRequest => ({
  idempotencyKey: key,
  type: 'notification',
  schema: {
    schemaVersion: 1,
    revision: 1,
    title,
    body: 'A bounded fixture body',
    effect: 'Acknowledges this fixture notification',
    acknowledgeLabel: 'Acknowledge',
  },
  destination: { chatId: -100_123, threadId: 42 },
  allowedUserId: 777,
});

describe('InteractionStore', () => {
  let directory: string;
  let now: Date;
  let store: InteractionStore;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'telegram-store-'));
    now = new Date('2026-08-01T12:00:00.000Z');
    store = new InteractionStore(join(directory, 'interactions.db'), { clock: () => now });
  });

  afterEach(async () => {
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('initializes every transactional table and passes SQLite integrity checking', () => {
    expect(store.health()).toEqual({
      integrity: 'ok',
      tables: [
        'callback_bindings',
        'delivery_attempts',
        'health_events',
        'interactions',
        'namespaces',
        'results',
      ],
    });
  });

  it('returns the original interaction for an identical idempotent submission', () => {
    const first = store.submit('jobsearch', 'job-search', request('packet-17-r1'));
    const second = store.submit('jobsearch', 'job-search', request('packet-17-r1'));

    expect(second).toEqual(first);
    expect(first.state).toBe('queued');
    expect(store.listInteractions('jobsearch', 'job-search')).toHaveLength(1);
  });

  it('rejects idempotency-key reuse with different immutable content', () => {
    store.submit('jobsearch', 'job-search', request('packet-17-r1'));
    expect(() => store.submit('jobsearch', 'job-search', request('packet-17-r1', 'Changed'))).toThrowError(
      IdempotencyConflict,
    );
  });

  it('strictly scopes interaction listing by namespace and workflow', () => {
    const expected = store.submit('jobsearch', 'job-search', request('job-1'));
    store.submit('default', 'alerts', request('default-1'));
    store.submit('jobsearch', 'other-workflow', request('job-other-1'));

    expect(store.listInteractions('jobsearch', 'job-search').map((item) => item.interactionId)).toEqual([
      expected.interactionId,
    ]);
  });

  it('keeps a definitively failed notice eligible while it remains queued', () => {
    const notice = store.submit('jobsearch', 'job-search', {
      idempotencyKey: 'scheduler-failure-1',
      type: 'notice',
      schema: {
        schemaVersion: 1,
        revision: 1,
        title: 'Scheduler failed',
        body: 'No substantive work ran.',
        effect: 'Review repair state.',
      },
      destination: { chatId: -100_123, threadId: 42 },
      allowedUserId: 777,
    });

    store.recordDeliveryAttempt(notice.interactionId, 'failed', 'transport_failed');

    expect(store.getInteraction(notice.interactionId).state).toBe('queued');
    expect(store.listPendingDelivery().map((item) => item.interactionId)).toContain(notice.interactionId);
    expect(store.selectPendingForContext(-100_123, 42, 777)).toEqual([]);
  });

  it('durably admits queued delivery once and leaves held work out of pending delivery after reopen', () => {
    const interaction = store.submit('jobsearch', 'job-search', request('admit-once'));
    expect(store.listPendingDelivery().map((item) => item.interactionId)).toContain(interaction.interactionId);

    now = new Date(now.getTime() + 1_000);
    expect(store.beginDelivery(interaction.interactionId)).toBe(true);
    const held = store.getInteraction(interaction.interactionId);
    expect(held.state).toBe('delivery_uncertain');
    expect(held.updatedAt).toBe(now.toISOString());
    expect(store.beginDelivery(interaction.interactionId)).toBe(false);
    expect(store.getInteraction(interaction.interactionId)).toEqual(held);
    expect(store.listPendingDelivery().map((item) => item.interactionId)).not.toContain(interaction.interactionId);

    store.close();
    store = new InteractionStore(join(directory, 'interactions.db'), { clock: () => now });
    expect(store.getInteraction(interaction.interactionId)).toEqual(held);
    expect(store.beginDelivery(interaction.interactionId)).toBe(false);
    expect(store.listPendingDelivery().map((item) => item.interactionId)).not.toContain(interaction.interactionId);
  });

  it('reports an unknown delivery admission without creating a record', () => {
    expect(() => store.beginDelivery('missing-interaction')).toThrowError(InteractionNotFound);
    expect(store.listInteractions('jobsearch', 'job-search')).toEqual([]);
  });

  it('preserves delivery receipt and callback bindings when admission is refused for delivered work', () => {
    const interaction = store.submit('jobsearch', 'job-search', request('already-delivered'));
    const delivery = { messageId: 901, chatId: -100_123, threadId: 42, bindings: { original: { action: 'ack', value: true } } };
    store.recordDeliverySuccess(interaction.interactionId, delivery);
    const originalBinding = store.activeCallbackBindings(interaction.interactionId)[0];
    if (originalBinding === undefined) throw new Error('expected original callback binding');
    store.applyCallback(
      originalBinding.token,
      { userId: 777, chatId: -100_123, threadId: 42 },
      { progress: { reviewed: true }, bindings: { next: { action: 'ack', value: 'done' } } },
    );
    const before = store.getInteraction(interaction.interactionId);
    const bindingsBefore = store.activeCallbackBindings(interaction.interactionId);

    expect(store.beginDelivery(interaction.interactionId)).toBe(false);

    expect(store.getInteraction(interaction.interactionId)).toEqual(before);
    expect(store.activeCallbackBindings(interaction.interactionId)).toEqual(bindingsBefore);
  });

  it('selects only scoped queued and delivered response cards and conditionally requeues delivered state', () => {
    const queued = store.submit('jobsearch', 'job-search', request('pending-queued'));
    const delivered = store.submit('jobsearch', 'job-search', request('pending-delivered'));
    const wrongUser = store.submit('jobsearch', 'job-search', { ...request('pending-wrong-user'), allowedUserId: 778 });
    const wrongChat = store.submit('jobsearch', 'job-search', { ...request('pending-wrong-chat'), destination: { chatId: -100_124, threadId: 42 } });
    const wrongThread = store.submit('jobsearch', 'job-search', { ...request('pending-wrong-thread'), destination: { chatId: -100_123, threadId: 43 } });
    const notice = store.submit('jobsearch', 'job-search', {
      ...request('pending-notice'),
      type: 'notice',
      schema: { schemaVersion: 1, revision: 1, title: 'Notice', body: 'Body', effect: 'No response' },
    });
    const answered = store.submit('jobsearch', 'job-search', request('pending-answered'));
    const uncertain = store.submit('jobsearch', 'job-search', request('pending-uncertain'));
    const failed = store.submit('jobsearch', 'job-search', request('pending-failed'));
    store.recordDeliverySuccess(delivered.interactionId, {
      messageId: 903, chatId: -100_123, threadId: 42, bindings: { old: { action: 'ack', value: true } },
    });
    const answeredToken = 'cb_pending_answered_12345678';
    store.recordDeliverySuccess(answered.interactionId, {
      messageId: 904, chatId: -100_123, threadId: 42,
      bindings: { [answeredToken]: { action: 'acknowledge', value: true } },
    });
    new ResultLifecycle(store).handleCallback({
      token: answeredToken, userId: 777, chatId: -100_123, threadId: 42,
    });
    store.recordDeliveryAttempt(uncertain.interactionId, 'uncertain', 'timeout');
    store.beginDelivery(failed.interactionId);
    store.recordDeliveryAttempt(failed.interactionId, 'failed', 'rejected', { admitted: true, exhausted: true });

    expect(store.selectPendingForContext(-100_123, 42, 777).map(({ interaction, replaceDelivered }) => ({ interactionId: interaction.interactionId, state: interaction.state, replaceDelivered })).sort((left, right) => left.interactionId.localeCompare(right.interactionId))).toEqual([
      { interactionId: delivered.interactionId, state: 'delivered', replaceDelivered: true },
      { interactionId: queued.interactionId, state: 'queued', replaceDelivered: false },
    ].sort((left, right) => left.interactionId.localeCompare(right.interactionId)));
    expect(store.selectPendingForContext(-100_123, 42, 778).map(({ interaction }) => interaction.interactionId)).toEqual([
      wrongUser.interactionId,
    ]);
    expect(store.selectPendingForContext(-100_124, 42, 777).map(({ interaction }) => interaction.interactionId)).toEqual([
      wrongChat.interactionId,
    ]);
    expect(store.selectPendingForContext(-100_123, 43, 777).map(({ interaction }) => interaction.interactionId)).toEqual([
      wrongThread.interactionId,
    ]);
    expect(store.getInteraction(notice.interactionId).state).toBe('queued');
    expect(store.getInteraction(answered.interactionId).state).toBe('answered');
    expect(store.getInteraction(uncertain.interactionId).state).toBe('delivery_uncertain');
    expect(store.getInteraction(failed.interactionId).state).toBe('failed');

    const prior = store.getInteraction(delivered.interactionId);
    const priorBindings = store.activeCallbackBindings(delivered.interactionId);
    expect(store.requeueDeliveredForContext(delivered.interactionId, -100_123, 42, 777)).toBe(true);
    expect(store.getInteraction(delivered.interactionId)).toMatchObject({
      state: 'queued', messageId: prior.messageId, chatId: prior.chatId, threadId: prior.threadId,
    });
    expect(store.activeCallbackBindings(delivered.interactionId)).toEqual(priorBindings);
    expect(store.requeueDeliveredForContext(answered.interactionId, -100_123, 42, 777)).toBe(false);
    expect(store.requeueDeliveredForContext(delivered.interactionId, -100_124, 42, 777)).toBe(false);
  });

  it('releases a definite failed attempt unless exhausted and keeps uncertain work held', () => {
    const retryable = store.submit('jobsearch', 'job-search', request('retryable'));
    expect(store.recordDeliveryAttempt(retryable.interactionId, 'failed', 'transport_failed')).toBe(1);
    expect(store.getInteraction(retryable.interactionId).state).toBe('queued');
    expect(store.listPendingDelivery().map((item) => item.interactionId)).toContain(retryable.interactionId);

    const exhausted = store.submit('jobsearch', 'job-search', request('exhausted'));
    expect(store.recordDeliveryAttempt(exhausted.interactionId, 'failed', 'transport_failed', { exhausted: true })).toBe(1);
    expect(store.getInteraction(exhausted.interactionId).state).toBe('failed');
    expect(store.listPendingDelivery().map((item) => item.interactionId)).not.toContain(exhausted.interactionId);

    const admitted = store.submit('jobsearch', 'job-search', request('admitted-failure'));
    expect(store.beginDelivery(admitted.interactionId)).toBe(true);
    expect(store.recordDeliveryAttempt(admitted.interactionId, 'failed', 'transport_failed', { admitted: true })).toBe(1);
    expect(store.getInteraction(admitted.interactionId).state).toBe('queued');
    expect(store.beginDelivery(admitted.interactionId)).toBe(true);
    expect(store.getInteraction(admitted.interactionId).state).toBe('delivery_uncertain');

    const exhaustedAfterAdmission = store.submit('jobsearch', 'job-search', request('admitted-exhausted'));
    expect(store.beginDelivery(exhaustedAfterAdmission.interactionId)).toBe(true);
    expect(
      store.recordDeliveryAttempt(exhaustedAfterAdmission.interactionId, 'failed', 'transport_failed', {
        admitted: true,
        exhausted: true,
      }),
    ).toBe(1);
    expect(store.getInteraction(exhaustedAfterAdmission.interactionId).state).toBe('failed');
    expect(store.beginDelivery(exhaustedAfterAdmission.interactionId)).toBe(false);

    const uncertain = store.submit('jobsearch', 'job-search', request('uncertain'));
    expect(store.recordDeliveryAttempt(uncertain.interactionId, 'uncertain', 'transport_timeout', { exhausted: true })).toBe(1);
    expect(store.getInteraction(uncertain.interactionId).state).toBe('delivery_uncertain');
    expect(store.beginDelivery(uncertain.interactionId)).toBe(false);
    expect(store.listPendingDelivery().map((item) => item.interactionId)).not.toContain(uncertain.interactionId);
  });

  it('keeps a pre-existing uncertain hold unavailable without explicit admitted classification', () => {
    const interaction = store.submit('jobsearch', 'job-search', request('legacy-hold'));
    expect(store.recordDeliveryAttempt(interaction.interactionId, 'uncertain', 'transport_timeout')).toBe(1);
    expect(store.getInteraction(interaction.interactionId).state).toBe('delivery_uncertain');
    expect(
      store.recordDeliveryAttempt(interaction.interactionId, 'failed', 'legacy_ambiguous_failure', { exhausted: true }),
    ).toBe(2);
    expect(store.getInteraction(interaction.interactionId).state).toBe('delivery_uncertain');
    expect(store.beginDelivery(interaction.interactionId)).toBe(false);
  });

  it('finalizes a held delivery with the exact receipt and replacement bindings', () => {
    const interaction = store.submit('jobsearch', 'job-search', request('finalize-held'));
    expect(store.beginDelivery(interaction.interactionId)).toBe(true);
    const delivery = { messageId: 902, chatId: -100_123, threadId: 42, bindings: { replacement: { action: 'ack', value: 'done' } } };

    expect(store.recordDeliverySuccess(interaction.interactionId, delivery)).toBe(1);
    expect(store.getInteraction(interaction.interactionId)).toMatchObject({
      state: 'delivered',
      messageId: delivery.messageId,
      chatId: delivery.chatId,
      threadId: delivery.threadId,
    });
    expect(store.activeCallbackBindings(interaction.interactionId).map(({ action, value }) => ({ action, value }))).toEqual([
      { action: 'ack', value: 'done' },
    ]);
  });

  it('persists a callback result for polling until revision-bound acknowledgement', async () => {
    const interaction = store.submit('jobsearch', 'job-search', request('result-1'));
    const delivery = new TelegramDelivery(store, {
      async sendMessage(input) { return { messageId: 900, chatId: input.chatId, threadId: input.threadId }; },
    }, { tokenFactory: () => 'cb_result_fixture_12345678' });
    await delivery.deliver(interaction.interactionId);
    const binding = store.activeCallbackBindings(interaction.interactionId)[0];
    if (binding === undefined) throw new Error('expected a delivered acknowledgement binding');
    const outcome = new ResultLifecycle(store).handleCallback({
      token: binding.token,
      userId: 777,
      chatId: -100_123,
      threadId: 42,
    });

    expect(outcome).toMatchObject({ resolved: true, result: { acknowledged: true } });
    const [result] = store.pollResults('jobsearch', 'job-search');
    expect(result?.result).toEqual(outcome.result);
    expect(store.recordResult(interaction.interactionId, { acknowledged: true }, 1)).toEqual(result);
    expect(result?.interactionId).toBe(interaction.interactionId);
    store.ackResult('jobsearch', 'job-search', interaction.interactionId, 1);
    expect(store.pollResults('jobsearch', 'job-search')).toEqual([]);
  });

  it('selects acknowledged answered records for explicit cleanup after seven days', () => {
    const oldAcknowledged = store.submit('jobsearch', 'job-search', request('old-acked'));
    const oldUnacknowledged = store.submit('jobsearch', 'job-search', request('old-open'));
    const unresolved = store.submit('jobsearch', 'job-search', request('unresolved'));
    const lifecycle = new ResultLifecycle(store);
    for (const interaction of [oldAcknowledged, oldUnacknowledged]) {
      const token = `cb_${interaction.interactionId.replaceAll('-', '').slice(0, 24)}`;
      store.recordDeliverySuccess(interaction.interactionId, {
        messageId: interaction.interactionId === oldAcknowledged.interactionId ? 901 : 902,
        chatId: -100_123,
        threadId: 42,
        bindings: { [token]: { action: 'acknowledge', value: true } },
      });
      lifecycle.handleCallback({ token, userId: 777, chatId: -100_123, threadId: 42 });
    }
    store.ackResult('jobsearch', 'job-search', oldAcknowledged.interactionId, 1);

    now = new Date(now.getTime() + 8 * DAY);

    expect(store.cleanupEligible('jobsearch', 'job-search', 7 * DAY).map((item) => item.interactionId)).toEqual([
      oldAcknowledged.interactionId,
    ]);
    expect(store.deleteCleanupEligible(7 * DAY)).toEqual([oldAcknowledged.interactionId]);
    expect(store.listInteractions('jobsearch', 'job-search').map((item) => item.interactionId)).toEqual(
      expect.arrayContaining([oldUnacknowledged.interactionId, unresolved.interactionId]),
    );
  });
});
