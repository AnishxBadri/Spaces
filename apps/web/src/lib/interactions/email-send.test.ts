import { randomUUID } from 'node:crypto'
import { Effect, Exit, Cause, Layer } from 'effect'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { db } from '@spaces/db'
import {
  accountConnection,
  document,
  emailDraft,
  entity,
  integration,
  interaction,
} from '@spaces/db/schema'
import type { OutgoingEmail } from '@spaces/sdk'
import { renderMessage } from '@spaces/sdk/testing'
import { writeIntegrationInteraction } from '@spaces/core/writes/interactions/write'
import type { QueuedJob } from '@spaces/core/queue/sender'
import { truncateAndReseed } from '#/test/reseed'
import { FIXTURE_ACTOR } from '../../../vitest.seed'
import {
  getDraftProgram,
  listDraftsProgram,
  saveDraftProgram,
  unsentDraftsProgram,
} from './email-drafts'
import type { DraftSave } from './email-drafts'
import {
  SendQueue,
  emailSenderProgram,
  mintMessageId,
  sendDraftProgram,
  settledOf,
} from './email-send'
import type { SendInput } from './email-send'
import { forwardQuote } from './email-draft-prefill'
import { logSyncedEmailProgram } from '#/lib/arrival/synced'

vi.mock('#/lib/queue', () => import('#/test/queue-stub'))

/**
 * Send up to the queue: who sends, what each message is, what is
 * refused before any job, and what a settled job does to the draft. The
 * plugin half runs in the worker's live test; here a stand-in queue
 * settles each job as told.
 */

const ME = { id: FIXTURE_ACTOR.id }
const MAILBOX = 'anish@fund.example'

const MANIFEST = {
  manifestVersion: 1,
  id: 'gmail',
  version: '0.1.0',
  sdk: '^1.4',
  name: 'Gmail',
  description: 'Mail.',
  settings: {},
  jobs: {
    send: {
      trigger: 'action',
      input: 'payload',
      interactive: true,
      retry: 0,
      uses: ['Secrets', 'Http', 'Content', 'Log'],
    },
  },
}

let connectionId = ''
let integrationId = ''

const connect = async (scopes: Array<string>) => {
  const row = (
    await db
      .insert(accountConnection)
      .values({
        userId: FIXTURE_ACTOR.id,
        provider: 'google',
        product: 'gmail',
        externalEmail: MAILBOX,
        tokensEnc: Buffer.from('never read'),
        scopes,
      })
      .returning({ id: accountConnection.id })
  ).at(0)
  if (!row) throw new Error('no connection')
  const bound = (
    await db
      .insert(integration)
      .values({
        capabilityId: 'gmail',
        version: '0.1.0',
        enabled: true,
        status: 'enabled',
        manifest: MANIFEST,
        connectionId: row.id,
      })
      .returning({ id: integration.id })
  ).at(0)
  if (!bound) throw new Error('no integration')
  connectionId = row.id
  integrationId = bound.id
}

const SENDING = ['openid', 'email', 'gmail.readonly', 'gmail.send']

beforeEach(async () => {
  await truncateAndReseed()
  connectionId = ''
  integrationId = ''
})

type Outcome = 'sent' | 'unfiled' | { failed: string } | 'pending'

/**
 * A queue whose jobs settle as `outcome` says; a sent one files its row,
 * an `unfiled` one completes without its row landing.
 */
const standIn = (
  outcome: (payload: OutgoingEmail) => Outcome | Promise<Outcome> = () =>
    'sent',
) => {
  const sent: Array<OutgoingEmail> = []
  const jobs = new Map<string, Array<QueuedJob>>()
  const layer = Layer.succeed(
    SendQueue,
    SendQueue.of({
      enqueue: (_queue, payload, key) =>
        Effect.promise(async () => {
          sent.push(payload)
          const out = await outcome(payload)
          if (out === 'sent') await fileOutgoing(payload)
          jobs.set(key, [
            out === 'pending'
              ? { state: 'active', output: null, createdOn: new Date() }
              : out === 'sent' || out === 'unfiled'
                ? {
                    state: 'completed',
                    output: { kind: 'completed', reason: '' },
                    createdOn: new Date(),
                  }
                : {
                    state: 'failed',
                    output: { kind: 'retryable', reason: out.failed },
                    createdOn: new Date(),
                  },
          ])
          return 'job'
        }),
      jobs: (_queue, key) => Effect.succeed(jobs.get(key) ?? null),
    }),
  )
  return { layer, sent }
}

/** The outgoing row the plugin's sent copy would land. */
const fileOutgoing = (payload: OutgoingEmail) =>
  db.transaction((tx) =>
    writeIntegrationInteraction(tx, {
      integrationId,
      kind: 'email',
      messageId: payload.messageId,
      threadId: null,
      subject: payload.subject,
      occurredAt: new Date(),
      meta: {
        kind: 'email',
        from: MAILBOX,
        to: payload.to.map((m) => m.email),
        cc: payload.cc.map((m) => m.email),
        ...(payload.bcc.length === 0
          ? {}
          : { bcc: payload.bcc.map((m) => m.email) }),
        date: new Date().toISOString(),
        mime_blob_sha: null,
      },
      body: null,
      edges: [],
    }),
  )

/**
 * The sent copy as Gmail hands it to the mailbox's sync: Gmail's own
 * Message-ID, the minted one kept under the plugin's header.
 */
const syncSentCopy = (payload: OutgoingEmail) =>
  Effect.runPromise(
    logSyncedEmailProgram(
      { integrationId },
      {
        providerMessageId: `gm-${randomUUID().slice(0, 8)}`,
        raw: Buffer.from(
          renderMessage({
            id: 'sent-copy',
            labelIds: ['SENT'],
            receivedAt: Date.now(),
            messageId: `${randomUUID()}@mail.gmail.com`,
            from: `Anish <${payload.from.email}>`,
            to: payload.to.map((m) => m.email),
            cc: payload.cc.map((m) => m.email),
            subject: payload.subject,
            body: payload.bodyMd,
            headers: { 'X-Spaces-Message-Id': `<${payload.messageId}>` },
          }),
        ),
        receivedAt: new Date(),
        labels: ['Sent'],
      },
    ),
  )

const draft = async (over: Partial<DraftSave> = {}) => {
  const id = randomUUID()
  await Effect.runPromise(
    saveDraftProgram(ME, {
      id,
      mode: 'new',
      inReplyToId: null,
      to: [{ email: 'dana@flent.example', name: 'Dana Moreau' }],
      cc: [{ email: 'kiran@flent.example' }],
      bcc: [{ email: 'priya@fund.example' }],
      subject: 'Flent — next steps',
      bodyMd: 'Thanks Dana.',
      attachments: [],
      ...over,
    }),
  )
  return id
}

const NO_FILLS = { fills: {}, accepted: [] }

const send = (
  queue: ReturnType<typeof standIn>,
  input: SendInput,
  timing = { waitMs: 2_000, pollMs: 10 },
) =>
  Effect.runPromiseExit(
    sendDraftProgram(ME, input, timing).pipe(Effect.provide(queue.layer)),
  )

const failure = <TValue, TError>(exit: Exit.Exit<TValue, TError>) =>
  Exit.isFailure(exit) ? Cause.squash(exit.cause) : null

const draftHeld = async (id: string) =>
  (await db.select().from(emailDraft).where(eq(emailDraft.id, id))).length

/** What the draft stores about its last send. */
const stored = async (id: string) => {
  const row = (
    await db
      .select({
        error: emailDraft.sendError,
        at: emailDraft.sendFailedAt,
      })
      .from(emailDraft)
      .where(eq(emailDraft.id, id))
  ).at(0)
  return row === undefined
    ? null
    : { error: row.error, failed: row.at !== null }
}

const aDocument = async (name: string, sizeBytes: number) => {
  const ent = (
    await db
      .insert(entity)
      .values({ kind: 'document', canonicalName: name })
      .returning({ id: entity.id })
  ).at(0)
  if (!ent) throw new Error('no document')
  const sha = randomUUID().replaceAll('-', '').padEnd(64, '0')
  await db.insert(document).values({
    entityId: ent.id,
    filename: name,
    kind: 'other',
    mime: 'application/pdf',
    sizeBytes,
    blobSha: sha,
  })
  return { id: ent.id, sha }
}

describe('the sender', () => {
  it('says to connect Gmail when the viewer has no mailbox', async () => {
    expect(await Effect.runPromise(emailSenderProgram(ME, null))).toEqual({
      _tag: 'unavailable',
      reason: 'Connect Gmail to send',
      href: '/settings/email-calendar',
    })
  })

  it('names the account to reconnect when it lacks gmail.send', async () => {
    await connect(['openid', 'email', 'gmail.readonly'])
    expect(await Effect.runPromise(emailSenderProgram(ME, null))).toEqual({
      _tag: 'reconnect',
      from: MAILBOX,
      connectionId,
    })
  })

  it('is ready with gmail.send', async () => {
    await connect(SENDING)
    expect(await Effect.runPromise(emailSenderProgram(ME, null))).toEqual({
      _tag: 'ready',
      from: MAILBOX,
    })
  })
})

describe('sendDraftProgram', () => {
  it('refuses without gmail.send and queues nothing', async () => {
    await connect(['openid', 'email', 'gmail.readonly'])
    const id = await draft()
    const queue = standIn()
    expect(
      failure(await send(queue, { draftId: id, ...NO_FILLS })),
    ).toMatchObject({
      _tag: 'SendRefused',
      message: 'Gmail asks you to sign in again',
    })
    expect(queue.sent).toHaveLength(0)
    expect(await draftHeld(id)).toBe(1)
    expect(await stored(id)).toEqual({
      error: 'Gmail asks you to sign in again',
      failed: true,
    })
  })

  it('sends one message to everyone, Bcc on the payload, and deletes the draft', async () => {
    await connect(SENDING)
    const id = await draft()
    const queue = standIn()
    const exit = await send(queue, { draftId: id, ...NO_FILLS })
    if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
    expect(queue.sent).toHaveLength(1)
    const payload = queue.sent.at(0)
    expect(payload).toMatchObject({
      messageId: mintMessageId(id, null, MAILBOX),
      from: { email: MAILBOX, name: FIXTURE_ACTOR.name },
      to: [{ email: 'dana@flent.example', name: 'Dana Moreau' }],
      cc: [{ email: 'kiran@flent.example' }],
      bcc: [{ email: 'priya@fund.example' }],
      inReplyTo: null,
      references: [],
      attachments: [],
    })
    expect(payload?.messageId).toBe(`spaces-${id}-all@fund.example`)
    expect(exit.value.sent).toBe(1)
    expect(exit.value.interactionIds).toHaveLength(1)
    expect(await draftHeld(id)).toBe(0)
  })

  it('threads a reply from the parent’s Message-ID and its thread', async () => {
    await connect(SENDING)
    const parent = await db.transaction((tx) =>
      writeIntegrationInteraction(tx, {
        integrationId,
        kind: 'email',
        messageId: 'q3@flent.example',
        threadId: 'root@flent.example',
        subject: 'Flent Q3',
        occurredAt: new Date(),
        meta: {
          kind: 'email',
          from: 'dana@flent.example',
          to: [MAILBOX],
          cc: [],
          date: new Date().toISOString(),
          mime_blob_sha: null,
        },
        body: null,
        edges: [],
      }),
    )
    if (parent.kind !== 'written') throw new Error('no parent')
    const id = await draft({ mode: 'reply', inReplyToId: parent.interactionId })
    const queue = standIn()
    const exit = await send(queue, { draftId: id, ...NO_FILLS })
    if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
    expect(queue.sent.at(0)).toMatchObject({
      inReplyTo: 'q3@flent.example',
      references: ['root@flent.example', 'q3@flent.example'],
    })
  })

  it('refuses files over 25 MB before any job, naming the limit', async () => {
    await connect(SENDING)
    const big = await aDocument('data-room.zip', 26 * 1024 * 1024)
    const id = await draft({ attachments: [{ documentId: big.id }] })
    const queue = standIn()
    expect(
      failure(await send(queue, { draftId: id, ...NO_FILLS })),
    ).toMatchObject({
      _tag: 'AttachmentsTooLarge',
      limitBytes: 25 * 1024 * 1024,
      message: 'The files come to 26.0 MB; Gmail sends 25 MB at most',
    })
    expect(queue.sent).toHaveLength(0)
    expect(await draftHeld(id)).toBe(1)
  })

  it('hands each file over as a blob URL, with its name and size', async () => {
    await connect(SENDING)
    const deck = await aDocument('deck.pdf', 1200)
    const id = await draft({ attachments: [{ documentId: deck.id }] })
    const queue = standIn()
    const exit = await send(queue, { draftId: id, ...NO_FILLS })
    if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
    const file = queue.sent.at(0)?.attachments.at(0)
    expect(file).toMatchObject({
      filename: 'deck.pdf',
      mime: 'application/pdf',
      sizeBytes: 1200,
    })
    expect(file?.url).toContain(`/api/blob/${deck.sha}?exp=`)
  })

  it('keeps the draft and says what Gmail said when the job fails', async () => {
    await connect(SENDING)
    const id = await draft()
    const queue = standIn(() => ({
      failed: 'Gmail answered 503: Backend Error',
    }))
    expect(
      failure(await send(queue, { draftId: id, ...NO_FILLS })),
    ).toMatchObject({
      _tag: 'SendFailed',
      message: 'Gmail answered 503: Backend Error',
    })
    expect(await draftHeld(id)).toBe(1)
  })

  it('stores the failure on the draft, leads Drafts and Today with it, and a sent retry clears it', async () => {
    await connect(SENDING)
    const older = await draft({ subject: 'Pilot terms' })
    const id = await draft({ subject: 'Re: Pilot terms' })
    const queue = standIn(() => ({ failed: 'Gmail answered 503' }))
    await send(queue, { draftId: older, ...NO_FILLS })
    // A later save of another draft would put it first; the failed one leads.
    await draft({ subject: 'Newest' })
    expect(await stored(older)).toEqual({
      error: 'Gmail answered 503',
      failed: true,
    })
    expect(await stored(id)).toEqual({ error: null, failed: false })
    const rows = await Effect.runPromise(listDraftsProgram(ME))
    expect(rows.map((r) => [r.subject, r.notSent])).toEqual([
      ['Pilot terms', true],
      ['Newest', false],
      ['Re: Pilot terms', false],
    ])
    expect(
      (await Effect.runPromise(getDraftProgram(ME, older))).sendError,
    ).toBe('Gmail answered 503')
    expect(await Effect.runPromise(unsentDraftsProgram(ME))).toEqual([
      { id: older, subject: 'Pilot terms' },
    ])

    // An edit keeps the failure: the draft has still not gone.
    await Effect.runPromise(
      saveDraftProgram(ME, {
        id: older,
        mode: 'new',
        inReplyToId: null,
        to: [{ email: 'dana@flent.example', name: 'Dana Moreau' }],
        cc: [],
        bcc: [],
        subject: 'Pilot terms',
        bodyMd: 'Edited after the failure.',
        attachments: [],
      }),
    )
    expect(await stored(older)).toMatchObject({ failed: true })
    const exit = await send(standIn(), { draftId: older, ...NO_FILLS })
    if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
    expect(await draftHeld(older)).toBe(0)
    expect(await Effect.runPromise(unsentDraftsProgram(ME))).toEqual([])
  })

  it('names a new sign-in when Gmail refused the grant', async () => {
    await connect(SENDING)
    const id = await draft()
    // The worker marks the connection when Google refuses the token.
    const queue = standIn(async () => {
      await db
        .update(accountConnection)
        .set({ status: 'error', errorReason: 'invalid_grant' })
        .where(eq(accountConnection.id, connectionId))
      return { failed: 'Google refused to send through Gmail. Reconnect Gmail' }
    })
    expect(
      failure(await send(queue, { draftId: id, ...NO_FILLS })),
    ).toMatchObject({
      _tag: 'SendFailed',
      message: 'Gmail asks you to sign in again',
    })
    expect(await stored(id)).toMatchObject({
      error: 'Gmail asks you to sign in again',
    })
  })

  it('keeps the draft, not sent, when the job completed but its sent row never landed', async () => {
    await connect(SENDING)
    const id = await draft()
    const exit = await send(
      standIn(() => 'unfiled'),
      { draftId: id, ...NO_FILLS },
    )
    expect(failure(exit)).toMatchObject({
      _tag: 'SendFailed',
      message:
        'Gmail took it, but the sent copy did not land here; Retry files it without sending again',
    })
    expect(await draftHeld(id)).toBe(1)
    expect(await stored(id)).toMatchObject({ failed: true })
    // Retry asks again under the same Message-ID; the plugin files the copy
    // it finds rather than sending it twice.
    const retry = standIn()
    const second = await send(retry, { draftId: id, ...NO_FILLS })
    if (Exit.isFailure(second)) throw new Error(Cause.pretty(second.cause))
    expect(retry.sent.map((p) => p.messageId)).toEqual([
      mintMessageId(id, null, MAILBOX),
    ])
    expect(await draftHeld(id)).toBe(0)
  })

  it('sends a forward whose copy Gmail hands back under its own Message-ID', async () => {
    await connect(SENDING)
    const parent = await db.transaction((tx) =>
      writeIntegrationInteraction(tx, {
        integrationId,
        kind: 'email',
        messageId: 'seed@acme-robotics.example',
        threadId: 'seed@acme-robotics.example',
        subject: 'Seed round',
        occurredAt: new Date('2026-09-21T10:04:00Z'),
        meta: {
          kind: 'email',
          from: 'jane@acme-robotics.example',
          to: [MAILBOX],
          cc: [],
          date: '2026-09-21T10:04:00.000Z',
          mime_blob_sha: null,
        },
        body: null,
        edges: [],
      }),
    )
    if (parent.kind !== 'written') throw new Error('no parent')
    const id = await draft({
      mode: 'forward',
      inReplyToId: parent.interactionId,
      to: [{ email: 'lp@harbor-lp.example', name: 'Lee Partner' }],
      cc: [],
      bcc: [],
      subject: 'Fwd: Seed round',
      bodyMd: `Lee, worth a look.\n\n${forwardQuote({
        from: 'jane@acme-robotics.example',
        to: [MAILBOX],
        cc: [],
        date: '2026-09-21T10:04:00.000Z',
        subject: 'Seed round',
        body: 'We are raising a seed round.',
      })}`,
    })
    // The job reports done without filing; the copy lands the way the
    // mailbox's sync files it, under the Message-ID Gmail gave it.
    const queue = standIn(async (payload): Promise<Outcome> => {
      await syncSentCopy(payload)
      return 'unfiled'
    })
    const exit = await send(queue, { draftId: id, ...NO_FILLS })
    if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
    expect(exit.value.sent).toBe(1)
    expect(await draftHeld(id)).toBe(0)
    const row = (
      await db
        .select({ messageId: interaction.messageId, meta: interaction.meta })
        .from(interaction)
        .where(eq(interaction.id, exit.value.interactionIds.at(0) ?? ''))
    ).at(0)
    expect(row?.messageId).toMatch(/@mail\.gmail\.com$/)
    expect(row?.meta).toMatchObject({
      from: MAILBOX,
      to: ['lp@harbor-lp.example'],
      sent_as: mintMessageId(id, null, MAILBOX),
    })
  })

  it('keeps the draft when Gmail has not answered in time', async () => {
    await connect(SENDING)
    const id = await draft()
    const queue = standIn(() => 'pending')
    const exit = await send(
      queue,
      { draftId: id, ...NO_FILLS },
      { waitMs: 50, pollMs: 10 },
    )
    expect(failure(exit)).toMatchObject({
      _tag: 'SendFailed',
      message: 'Gmail didn’t answer',
    })
    expect(await draftHeld(id)).toBe(1)
  })
})

describe('a draft with variables', () => {
  async function aFounder(email: string, first: string | null, last: string) {
    const { resolveEntity } =
      await import('@spaces/core/writes/entities/resolve')
    const { setValues } = await import('@spaces/core/writes/attributes/values')
    const person = await resolveEntity({
      kind: 'person',
      name: [first, last].filter(Boolean).join(' '),
      keys: { email },
      source: { class: 'manual' },
    })
    await setValues({
      entityId: person.entityId,
      patch: { first_name: first, last_name: last },
      actor: { type: 'user', id: FIXTURE_ACTOR.id },
    })
    return { email, entityId: person.entityId }
  }

  const personalised = async () => {
    await connect(SENDING)
    const dana = await aFounder('dana@flent.example', 'Dana', 'Moreau')
    const okafor = await aFounder('ade@northgate.example', null, 'Okafor')
    const id = await draft({
      to: [dana, okafor],
      cc: [{ email: 'kiran@flent.example' }],
      subject: 'Hello {{name.first}}',
      bodyMd: 'Hi {{name.first}}, about the round.',
    })
    return { id, dana, okafor }
  }

  it('refuses a blank neither filled nor left blank, and queues nothing', async () => {
    const { id } = await personalised()
    const queue = standIn()
    expect(
      failure(await send(queue, { draftId: id, ...NO_FILLS })),
    ).toMatchObject({
      _tag: 'SendRefused',
      message:
        '{{name.first}} is blank for ade@northgate.example: fill it or leave it blank',
    })
    expect(queue.sent).toHaveLength(0)
  })

  it('sends one message per To recipient, resolved here, Cc on each', async () => {
    const { id, dana, okafor } = await personalised()
    const queue = standIn()
    const exit = await send(queue, {
      draftId: id,
      fills: { [okafor.email]: { 'name.first': 'Ade' } },
      accepted: [],
    })
    if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
    expect(
      queue.sent.map((p) => [p.to.map((t) => t.email), p.subject, p.bodyMd]),
    ).toEqual([
      [[dana.email], 'Hello Dana', 'Hi Dana, about the round.'],
      [[okafor.email], 'Hello Ade', 'Hi Ade, about the round.'],
    ])
    for (const p of queue.sent)
      expect(p.cc).toEqual([{ email: 'kiran@flent.example' }])
    expect(new Set(queue.sent.map((p) => p.messageId)).size).toBe(2)
    expect(exit.value.interactionIds).toHaveLength(2)
    expect(await draftHeld(id)).toBe(0)
  })

  it('sends a blank left blank empty', async () => {
    const { id, okafor } = await personalised()
    const queue = standIn()
    const exit = await send(queue, {
      draftId: id,
      fills: {},
      accepted: [okafor.email],
    })
    if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
    expect(queue.sent.at(1)?.subject).toBe('Hello ')
  })

  it('after a partial failure keeps the draft, and the next press sends only what is left', async () => {
    const { id, okafor } = await personalised()
    const fills = { [okafor.email]: { 'name.first': 'Ade' } }
    const first = standIn((p) =>
      p.to.at(0)?.email === okafor.email
        ? { failed: 'Gmail answered 500' }
        : 'sent',
    )
    expect(
      failure(await send(first, { draftId: id, fills, accepted: [] })),
    ).toMatchObject({
      _tag: 'SendFailed',
      message: '1 of 2 sent · Gmail answered 500',
    })
    expect(await draftHeld(id)).toBe(1)
    const second = standIn()
    const exit = await send(second, { draftId: id, fills, accepted: [] })
    if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
    expect(second.sent.map((p) => p.to.at(0)?.email)).toEqual([okafor.email])
    expect(await draftHeld(id)).toBe(0)
  })
})

describe('settledOf', () => {
  it('reads a rate-limited completion as still going', () => {
    const at = new Date()
    expect(
      settledOf([
        {
          state: 'completed',
          output: { kind: 'rate-limited', reason: 'x' },
          createdOn: at,
        },
      ]),
    ).toEqual({ _tag: 'pending' })
    expect(settledOf(null)).toEqual({ _tag: 'pending' })
  })
})
