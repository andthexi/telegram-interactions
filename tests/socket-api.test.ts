import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ResultLifecycle } from '../src/lifecycle.js';
import { InteractionService } from '../src/service.js';
import { UnixSocketServer } from '../src/socket-api.js';
import { InteractionStore } from '../src/store.js';
import { TelegramDelivery } from '../src/telegram.js';

const MAX_RESPONSE_BYTES = 65_536;

const submitMessage = (key = 'packet-1', includeTarget = true) => ({
  op: 'submit',
  namespace: 'jobsearch',
  workflow: 'job-search',
  request: {
    idempotencyKey: key,
    type: 'notification',
    schema: {
      schemaVersion: 1,
      revision: 1,
      title: 'Review',
      body: 'Fixture body',
      effect: 'Acknowledge the fixture',
      acknowledgeLabel: 'Acknowledge',
    },
    ...(includeTarget ? { destination: { chatId: -100_123, threadId: 42 }, allowedUserId: 777 } : {}),
  },
});

const roundTripWithBytes = async (
  socketPath: string,
  payload: Buffer,
  maxResponseBytes = MAX_RESPONSE_BYTES,
): Promise<{ response: Record<string, unknown>; responseBytes: number }> =>
  new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let response = Buffer.alloc(0);
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(error);
    };
    socket.once('error', fail);
    socket.on('data', (chunk: Buffer) => {
      const newlineInChunk = chunk.indexOf(0x0a);
      const responseBytes = response.length + (newlineInChunk >= 0 ? newlineInChunk + 1 : chunk.length);
      if (responseBytes > maxResponseBytes) {
        fail(new Error(`response exceeds ${maxResponseBytes} bytes`));
        return;
      }
      response = Buffer.concat([response, newlineInChunk >= 0 ? chunk.subarray(0, newlineInChunk + 1) : chunk]);
      if (newlineInChunk >= 0) {
        const newline = response.length - 1;
        settled = true;
        socket.end();
        resolve({
          response: JSON.parse(response.subarray(0, newline).toString('utf8')) as Record<string, unknown>,
          responseBytes,
        });
      }
    });
    socket.once('connect', () => socket.write(Buffer.concat([payload, Buffer.from('\n')])));
  });

const roundTrip = async (socketPath: string, payload: Buffer): Promise<Record<string, unknown>> =>
  (await roundTripWithBytes(socketPath, payload)).response;

const pollMessage = (limit = 100) => ({
  op: 'poll-results',
  namespace: 'jobsearch',
  workflow: 'job-search',
  limit,
});

const pollBuffer = (limit = 100): Buffer => Buffer.from(JSON.stringify(pollMessage(limit)));

const ackMessage = (interactionId: string, revision = 1) => ({
  op: 'ack-result',
  namespace: 'jobsearch',
  workflow: 'job-search',
  interactionId,
  revision,
});

const maxReplySchema = {
  schemaVersion: 1,
  revision: 1,
  title: 'T'.repeat(120),
  body: 'B'.repeat(3_000),
  effect: 'E'.repeat(500),
  minLength: 2_000,
  maxLength: 2_000,
  submitLabel: 'S'.repeat(80),
};

const maxOption = (index: number) => ({
  value: `V${index}${'x'.repeat(62)}`,
  label: 'L'.repeat(80),
  effect: 'E'.repeat(500),
});

const maxChoiceSchema = {
  schemaVersion: 1,
  revision: 1,
  title: 'T'.repeat(120),
  body: 'B'.repeat(3_000),
  effect: 'E'.repeat(500),
  options: Array.from({ length: 10 }, (_, index) => maxOption(index)),
  replyOption: maxOption(0).value,
  reply: {
    minLength: 2_000,
    maxLength: 2_000,
    submitLabel: 'S'.repeat(80),
  },
};

const maxMultiFieldSchema = {
  schemaVersion: 1,
  revision: 1,
  title: 'T'.repeat(120),
  body: 'B'.repeat(3_000),
  effect: 'E'.repeat(500),
  fields: Array.from({ length: 8 }, (_, index) => ({
    name: `F${index}${'n'.repeat(62)}`,
    label: 'L'.repeat(80),
    options: Array.from({ length: 10 }, (_, optionIndex) => maxOption(optionIndex)),
  })),
  reviewLabel: 'R'.repeat(80),
  confirmLabel: 'C'.repeat(80),
};

describe('Unix socket NDJSON API', () => {
  let directory: string;
  let socketPath: string;
  let store: InteractionStore;
  let server: UnixSocketServer;
  let nextMessageId: number;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'telegram-socket-'));
    socketPath = join(directory, 'service.sock');
    store = new InteractionStore(join(directory, 'interactions.db'));
    nextMessageId = 10_000;
    server = new UnixSocketServer(socketPath, new InteractionService(store, {
      defaultDestination: { chatId: -100_123, threadId: 42 },
      defaultAllowedUserId: 777,
    }).handle);
  });

  afterEach(async () => {
    await server.stop();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });

  const submitAndDeliver = async (key: string, type: string, schema: Record<string, unknown>) => {
    const submission = submitMessage(key);
    const response = await roundTrip(socketPath, Buffer.from(JSON.stringify({
      ...submission,
      request: { ...submission.request, type, schema },
    })));
    expect(response).toMatchObject({ ok: true, state: 'queued' });
    const interactionId = response.interactionId;
    expect(typeof interactionId).toBe('string');
    const id = interactionId as string;
    const delivery = new TelegramDelivery(store, {
      sendMessage: async (input) => ({
        messageId: nextMessageId++,
        chatId: input.chatId,
        threadId: input.threadId,
      }),
    });
    await delivery.deliver(id);
    return store.getInteraction(id);
  };

  const resolveCallback = (interactionId: string, action: string, value?: unknown): void => {
    const interaction = store.getInteraction(interactionId);
    const binding = store.activeCallbackBindings(interactionId).find((candidate) =>
      candidate.action === action && (value === undefined || candidate.value === value));
    expect(binding).toBeDefined();
    if (binding === undefined) throw new Error(`missing ${action} callback fixture`);
    const lifecycle = new ResultLifecycle(store);
    lifecycle.handleCallback({
      token: binding.token,
      userId: interaction.allowedUserId,
      chatId: interaction.destination.chatId,
      threadId: interaction.destination.threadId ?? null,
    });
  };

  const resolveReply = (interactionId: string, text: string): void => {
    const interaction = store.getInteraction(interactionId);
    if (interaction.messageId === null) throw new Error('reply fixture has no delivered message');
    const outcome = new ResultLifecycle(store).handleReply({
      userId: interaction.allowedUserId,
      chatId: interaction.destination.chatId,
      threadId: interaction.destination.threadId ?? null,
      replyToMessageId: interaction.messageId,
      text,
    });
    expect(outcome).toMatchObject({ interactionId, resolved: true });
  };

  const resolveMultiField = (interactionId: string, fields: number): void => {
    const interaction = store.getInteraction(interactionId);
    const lifecycle = new ResultLifecycle(store);
    const inbound = {
      userId: interaction.allowedUserId,
      chatId: interaction.destination.chatId,
      threadId: interaction.destination.threadId ?? null,
    };
    for (let index = 0; index < fields; index += 1) {
      const binding = store.activeCallbackBindings(interactionId).find((candidate) => candidate.action === 'wizard_select');
      expect(binding).toBeDefined();
      if (binding === undefined) throw new Error('missing wizard_select callback fixture');
      lifecycle.handleCallback({ ...inbound, token: binding.token });
    }
    const confirm = store.activeCallbackBindings(interactionId).find((candidate) => candidate.action === 'wizard_confirm');
    expect(confirm).toBeDefined();
    if (confirm === undefined) throw new Error('missing wizard_confirm callback fixture');
    expect(lifecycle.handleCallback({ ...inbound, token: confirm.token })).toMatchObject({
      interactionId,
      resolved: true,
    });
  };

  it('keeps whole unacknowledged results within the UTF-8 response-byte and requested-count bounds', async () => {
    await server.start();
    const ids: string[] = [];
    for (let index = 0; index < 6; index += 1) {
      const interaction = await submitAndDeliver(`byte-batch-${index}`, 'reply_text', maxReplySchema);
      ids.push(interaction.interactionId);
      resolveReply(interaction.interactionId, '\u0000'.repeat(2_000));
    }
    const durableOrder = store.pollResults('jobsearch', 'job-search', 100).map((result) => result.interactionId);

    const countLimited = await roundTripWithBytes(socketPath, Buffer.from(JSON.stringify(pollMessage(2))));
    expect(countLimited.responseBytes).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    expect((countLimited.response.results as unknown[])).toHaveLength(2);
    const singleResult = await roundTripWithBytes(socketPath, Buffer.from(JSON.stringify(pollMessage(1))));
    expect((singleResult.response.results as unknown[])).toHaveLength(1);
    expect(singleResult.responseBytes).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);

    const poll = pollBuffer();
    const first = await roundTripWithBytes(socketPath, poll);
    const firstResults = first.response.results as Array<Record<string, unknown>>;
    console.info('poll response bytes', first.responseBytes, 'whole results', firstResults.length);
    expect(first.responseBytes).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    expect(first.responseBytes).toBe(Buffer.byteLength(JSON.stringify(first.response), 'utf8') + 1);
    expect(firstResults.length).toBeGreaterThan(0);
    expect(firstResults.length).toBeLessThan(ids.length);
    expect(firstResults.map((result) => result.interactionId)).toEqual(durableOrder.slice(0, firstResults.length));
    expect((firstResults[0]?.result as Record<string, unknown>).text).toBe('\u0000'.repeat(2_000));
    expect(Buffer.byteLength(JSON.stringify(firstResults[0]), 'utf8')).toBeGreaterThan(12_000);
    expect(store.pollResults('jobsearch', 'job-search', 100)).toHaveLength(6);
    await expect(roundTripWithBytes(socketPath, poll, 32)).rejects.toThrow('response exceeds 32 bytes');

    const repeated = await roundTripWithBytes(socketPath, poll);
    expect(repeated.response).toEqual(first.response);
    expect(repeated.responseBytes).toBe(first.responseBytes);

    for (const result of firstResults) {
      const ack = await roundTrip(socketPath, Buffer.from(JSON.stringify(ackMessage(result.interactionId as string))));
      expect(ack).toMatchObject({ ok: true, acknowledged: true });
    }
    const remainder = await roundTripWithBytes(socketPath, poll);
    const remainingResults = remainder.response.results as Array<Record<string, unknown>>;
    expect(remainder.responseBytes).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    expect(remainingResults.map((result) => result.interactionId)).toEqual(durableOrder.slice(firstResults.length));
    expect(store.pollResults('jobsearch', 'job-search', 100).map((result) => result.interactionId))
      .toEqual(durableOrder.slice(firstResults.length));
    for (const result of remainingResults) {
      expect(await roundTrip(socketPath, Buffer.from(JSON.stringify(ackMessage(result.interactionId as string)))))
        .toMatchObject({ ok: true, acknowledged: true });
    }
    expect((await roundTrip(socketPath, pollBuffer())).results).toEqual([]);
    expect(store.pollResults('jobsearch', 'job-search', 100)).toEqual([]);
  });

  it('reports an individually oversized legacy result without losing its durable remainder', async () => {
    await server.start();
    const interaction = await submitAndDeliver('legacy-oversized-result', 'reply_text', maxReplySchema);
    resolveReply(interaction.interactionId, 'x'.repeat(2_000));

    const legacyResult = { text: 'x'.repeat(MAX_RESPONSE_BYTES) };
    const database = new Database(join(directory, 'interactions.db'));
    try {
      database.prepare('UPDATE results SET result_json = ? WHERE interaction_id = ?')
        .run(JSON.stringify(legacyResult), interaction.interactionId);
    } finally {
      database.close();
    }

    const response = await roundTrip(socketPath, pollBuffer());
    expect(response).toEqual({
      ok: false,
      error: {
        code: 'result_too_large',
        message: 'a single result exceeds the maximum poll response size',
      },
    });
    expect(store.pollResults('jobsearch', 'job-search', 100)).toMatchObject([
      { interactionId: interaction.interactionId, result: legacyResult, acknowledgedAt: null },
    ]);
  });

  it('fits maximum valid multibyte, optional-reply, and eight-field results as whole records', async () => {
    await server.start();

    const textReply = await submitAndDeliver('max-unicode-reply', 'reply_text', maxReplySchema);
    resolveReply(textReply.interactionId, '界'.repeat(2_000));

    const optionalReply = await submitAndDeliver('max-optional-reply', 'choice_with_optional_reply', maxChoiceSchema);
    resolveCallback(optionalReply.interactionId, 'choose', maxChoiceSchema.replyOption);
    expect(store.getInteraction(optionalReply.interactionId).progress).toMatchObject({ phase: 'awaiting_reply' });
    resolveReply(optionalReply.interactionId, '\u0000'.repeat(2_000));

    const multiField = await submitAndDeliver('max-multi-field', 'multi_enum_object', maxMultiFieldSchema);
    resolveMultiField(multiField.interactionId, 8);

    const received = await roundTripWithBytes(socketPath, pollBuffer());
    const results = received.response.results as Array<Record<string, unknown>>;
    console.info('maximum-valid poll response bytes', received.responseBytes);
    expect(received.responseBytes).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    expect(received.responseBytes).toBe(Buffer.byteLength(JSON.stringify(received.response), 'utf8') + 1);
    expect(results).toHaveLength(3);
    const replyResult = results.find((result) => result.interactionId === textReply.interactionId);
    const optionalReplyResult = results.find((result) => result.interactionId === optionalReply.interactionId);
    const multiResult = results.find((result) => result.interactionId === multiField.interactionId);
    expect((replyResult?.result as Record<string, unknown>).text).toBe('界'.repeat(2_000));
    expect((optionalReplyResult?.result as Record<string, unknown>)).toEqual({
      value: maxChoiceSchema.replyOption,
      text: '\u0000'.repeat(2_000),
    });
    const multiValues = (multiResult?.result as Record<string, unknown>).values as Record<string, unknown>;
    expect(Object.keys(multiValues)).toHaveLength(8);
    for (const field of maxMultiFieldSchema.fields) {
      expect(field.options.map((option) => option.value)).toContain(multiValues[field.name]);
    }
    const singleResultResponseBytes = results.map((result) =>
      Buffer.byteLength(JSON.stringify({ ok: true, results: [result] }), 'utf8') + 1);
    console.info('maximum-valid individual response bytes', singleResultResponseBytes);
    for (const responseBytes of singleResultResponseBytes) expect(responseBytes).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    const durableOrder = store.pollResults('jobsearch', 'job-search', 100).map((result) => result.interactionId);
    expect(results.map((result) => result.interactionId)).toEqual(durableOrder);
    expect(durableOrder).toHaveLength(3);
  });

  it('removes a stale socket inode before listening', async () => {
    const { spawn } = await import('node:child_process');
    const stale = spawn(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(socketPath)},()=>process.stdout.write('ready\\n'))`], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise<void>((resolve, reject) => {
      stale.once('error', reject);
      stale.stdout.once('data', () => resolve());
    });
    stale.kill('SIGKILL');
    await new Promise<void>((resolve) => stale.once('exit', () => resolve()));

    await server.start();
    await expect(roundTrip(socketPath, Buffer.from(JSON.stringify(submitMessage('recovered'))))).resolves.toMatchObject({ ok: true });
  });

  it('submits idempotently over an owner-only socket and removes the socket on stop', async () => {
    await server.start();
    const payload = Buffer.from(JSON.stringify(submitMessage()));
    const first = await roundTrip(socketPath, payload);
    const second = await roundTrip(socketPath, payload);

    expect(first).toEqual(second);
    expect(first).toMatchObject({ ok: true, state: 'queued', revision: 1 });
    expect(typeof first.interactionId).toBe('string');
    expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
    await server.stop();
    await expect(readFile(socketPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects invalid JSON and unknown operations deterministically', async () => {
    await server.start();
    await expect(roundTrip(socketPath, Buffer.from('{not-json'))).resolves.toEqual({
      ok: false,
      error: { code: 'invalid_json', message: 'request must be one JSON object' },
    });
    await expect(roundTrip(socketPath, Buffer.from('{"op":"erase-everything"}'))).resolves.toEqual({
      ok: false,
      error: { code: 'unknown_operation', message: 'unsupported operation: erase-everything' },
    });
  });

  it('rejects malformed submissions before touching the store', () => {
    const service = new InteractionService(store, {
      defaultDestination: { chatId: -100_123, threadId: 42 },
      defaultAllowedUserId: 777,
    });
    expect(service.handle({ ...submitMessage(), namespace: '../escape' })).toEqual({
      ok: false,
      error: {
        code: 'invalid_scope',
        message: 'namespace must be a bounded lowercase namespace',
      },
    });
    expect(store.listInteractions('jobsearch', 'job-search')).toEqual([]);
  });

  it('bounds request frames without stopping the server', async () => {
    server = new UnixSocketServer(socketPath, new InteractionService(store, {
      defaultDestination: { chatId: -100_123, threadId: 42 },
      defaultAllowedUserId: 777,
    }).handle, { maxRequestBytes: 1_024 });
    await server.start();
    await expect(roundTrip(socketPath, Buffer.alloc(1_025, 'x'))).resolves.toEqual({
      ok: false,
      error: { code: 'request_too_large', message: 'request exceeds 1024 bytes' },
    });
    await expect(roundTrip(socketPath, Buffer.from(JSON.stringify(submitMessage('packet-2'))))).resolves.toMatchObject({
      ok: true,
      state: 'queued',
    });
  });

  it('uses service defaults when target fields are omitted', () => {
    const service = new InteractionService(store, {
      defaultDestination: { chatId: -100_123, threadId: 42 },
      defaultAllowedUserId: 777,
    });
    const response = service.handle(submitMessage('defaults', false));
    expect(response).toMatchObject({ ok: true, state: 'queued' });
    expect(store.listInteractions('jobsearch', 'job-search')[0]).toMatchObject({
      destination: { chatId: -100_123, threadId: 42 },
      allowedUserId: 777,
    });
  });
});
