import { createHash } from 'node:crypto'
import { simpleParser } from 'mailparser'
import type { AddressObject, ParsedMail } from 'mailparser'
import {
  messageIdList,
  normalizeMessageId,
  parseForwarded,
  threadRoot,
} from './forwarded'
import type { Address, ForwardedBlock } from './forwarded'
import { refusal } from './noise'
import type { Refusal } from './noise'
import { referencedCids, sortAttachments } from './attachments'
import type { SortedAttachments } from './attachments'
import { stripAttachmentBodies } from './strip-mime'
import { storableText } from './storable-text'

/**
 * One fetched message → what the poll writes, or why it writes nothing.
 * No database and no network: `mailparser` turns the bytes into
 * headers and text, and everything after that is a pure function of them, so
 * the forward fixtures and the noise table are asserted with no Postgres.
 *
 * The shape is the interaction's, not the message's. On a BCC the message is
 * the conversation, headers and all. On a **true forward** the message
 * is a wrapper — from the forwarder, no References, the original's headers
 * printed at the top of the body — so the sender, the participants, the date,
 * the subject and the thread all come out of the Forwarded-message block.
 *
 * The dedupe key is the RFC Message-ID (`interaction_message_id_unique`), and
 * a forward is where that needs a second thought: two presses of Forward mint
 * two wrapper Message-IDs for one original. So a forward is keyed on the
 * original — its own Message-ID when the block prints one, else an id derived
 * from the original's sender, date and subject (`derivedMessageId`), which is
 * what makes "forward it again" and "my partner forwarded it too" land on the
 * row already written.
 */

export type ArrivalMessage = {
  /** Stored without angle brackets; the dedupe key. */
  messageId: string
  threadId: string
  subject: string | null
  occurredAt: Date
  /** The conversation's sender — the original's on a true forward. */
  from: Address | null
  /** Who forwarded it, on a true forward; null for a BCC. */
  forwarder: Address | null
  /** Sender, To and Cc, deduped, the mailbox itself left out. */
  participants: Array<Address>
  /**
   * To and Cc as the conversation addressed them, the mailbox left out —
   * the fields `decideParticipants` reads. The original's on a true
   * forward.
   */
  to: Array<Address>
  cc: Array<Address>
  /**
   * Blind copies, on a message this mailbox sent: never participants, kept
   * only in `meta.bcc`. Empty on a true forward.
   */
  bcc: Array<Address>
  /** The plain-text body, stored as the interaction's note. */
  body: string
  forwarded: boolean
  /**
   * The parts that are documents, and the ones skipped as inline or
   * signature images. On a true forward these are
   * the wrapper's parts, which is where every client puts the original's
   * attachments.
   */
  attachments: SortedAttachments
  /**
   * The raw RFC 5322 bytes as stored — the wrapper's on a true forward:
   * headers, text and HTML parts and inline `cid:` images as fetched, each
   * attachment part's body dropped (`stripAttachmentBodies`).
   */
  mime: Buffer
}

export type Arrival =
  | {
      kind: 'message'
      message: ArrivalMessage
      /** The id this workspace minted for it, on a copy of mail sent here. */
      sentAs: string | null
    }
  | { kind: 'refused'; refusal: Refusal; messageId: string | null }

export type ArrivalOptions = {
  /** The mailbox's own address, never a participant. */
  mailboxAddress: string
  /** When the message has no readable date at all. */
  receivedAt: Date
  /**
   * The mailbox is the member's own, so its mail carrying the id minted here
   * (`mintedIdOf`) is a copy of what they sent from this workspace: read on
   * its own headers, never as a forward or as noise.
   */
  trustMintedId?: true
}

const FORWARD_SUBJECT = /^\s*(?:fwd?|fw)\s*:/i

/** Parse the raw bytes, then `toArrival`. */
export async function arrivalFromSource(
  source: Buffer | string,
  opts: ArrivalOptions,
): Promise<Arrival> {
  const parsed = await simpleParser(source, {
    skipImageLinks: true,
    skipTextToHtml: true,
    skipTextLinks: true,
  })
  return toArrival(
    parsed,
    opts,
    typeof source === 'string' ? Buffer.from(source) : source,
  )
}

/**
 * The one door every message leaves by: each string is the sender's and
 * lands in a `text` or `jsonb` column, so each passes `storableText`.
 */
export function toArrival(
  parsed: ParsedMail,
  opts: ArrivalOptions,
  mime: Buffer,
): Arrival {
  const arrival = judgeArrival(parsed, opts, mime)
  return arrival.kind === 'message'
    ? {
        kind: 'message',
        message: storableMessage(arrival.message),
        sentAs: arrival.sentAs,
      }
    : arrival
}

/**
 * Every field spelled out, no spread, so a field added to `ArrivalMessage`
 * fails to compile here until it is cleaned or said to need nothing.
 */
function storableMessage(m: ArrivalMessage): ArrivalMessage {
  return {
    messageId: storableText(m.messageId),
    threadId: storableText(m.threadId),
    subject: m.subject === null ? null : storableText(m.subject),
    occurredAt: m.occurredAt,
    from: m.from === null ? null : storableAddress(m.from),
    forwarder: m.forwarder === null ? null : storableAddress(m.forwarder),
    participants: m.participants.map(storableAddress),
    to: m.to.map(storableAddress),
    cc: m.cc.map(storableAddress),
    bcc: m.bcc.map(storableAddress),
    body: storableText(m.body),
    forwarded: m.forwarded,
    attachments: {
      file: m.attachments.file.map((f) => ({
        filename: storableText(f.filename),
        mime: f.mime === null ? null : storableText(f.mime),
        content: f.content,
      })),
      skipped: m.attachments.skipped.map((s) => ({
        filename: storableText(s.filename),
        reason: s.reason,
      })),
    },
    mime: m.mime,
  }
}

function storableAddress(a: Address): Address {
  return {
    email: storableText(a.email),
    name: a.name === null ? null : storableText(a.name),
  }
}

/** The judgement on the parsed mail, before its text is made storable. */
function judgeArrival(
  parsed: ParsedMail,
  opts: ArrivalOptions,
  mime: Buffer,
): Arrival {
  const ownId = normalizeMessageId(parsed.messageId)
  const references = referencesOf(parsed.references)
  const inReplyTo = normalizeMessageId(
    parsed.inReplyTo === undefined
      ? null
      : messageIdList(parsed.inReplyTo).at(0),
  )
  const text = parsed.text ?? ''
  const outerFrom = addresses(parsed.from).at(0) ?? null
  // Decided on the outer headers first: the member's own mail quotes
  // whatever it forwards, and says nothing about who wrote it.
  const sentAs =
    opts.trustMintedId === true
      ? mintedIdOf(mime, outerFrom?.email ?? null, opts.mailboxAddress)
      : null

  const block = parseForwarded(text)
  const isForward =
    sentAs === null &&
    block !== null &&
    ((references.length === 0 && inReplyTo === null) ||
      FORWARD_SUBJECT.test(parsed.subject ?? ''))
  const original: ForwardedBlock | null = isForward ? block : null

  const sender = original?.from ?? outerFrom
  const subject =
    original?.subject ??
    (original === null
      ? (parsed.subject ?? null)
      : (parsed.subject?.replace(FORWARD_SUBJECT, '').trim() ?? null))

  // A copy of mail sent here is never noise; a missing id still refuses below.
  const refused =
    sentAs !== null
      ? null
      : refusal({
          messageId: ownId,
          autoSubmitted: rawHeader(parsed, 'auto-submitted'),
          xAutoreply:
            rawHeader(parsed, 'x-autoreply') !== null ||
            rawHeader(parsed, 'x-autorespond') !== null,
          listUnsubscribe: rawHeader(parsed, 'list-unsubscribe') !== null,
          precedence: rawHeader(parsed, 'precedence'),
          sender: sender?.email ?? null,
          subject,
        })
  if (refused !== null)
    return { kind: 'refused', refusal: refused, messageId: ownId }
  // `refusal` already said no to a missing id; this narrows it for the type.
  if (ownId === null)
    return {
      kind: 'refused',
      refusal: { reason: 'no-message-id', detail: 'no Message-ID header' },
      messageId: null,
    }

  const attachments = sortAttachments(parsed.attachments, parsed.html)
  const stored = stripAttachmentBodies(mime, referencedCids(parsed.html))
  const mailbox = opts.mailboxAddress.trim().toLowerCase()
  const notMailbox = (a: Address) => a.email !== mailbox
  const to = (original !== null ? original.to : addresses(parsed.to)).filter(
    notMailbox,
  )
  const cc = (original !== null ? original.cc : addresses(parsed.cc)).filter(
    notMailbox,
  )
  const headerDate = dateHeaderOf(parsed)
  const participants = dedupe(
    original !== null
      ? [original.from, ...original.to, ...original.cc]
      : [outerFrom, ...addresses(parsed.to), ...addresses(parsed.cc)],
  ).filter((a) => a.email !== mailbox)

  if (original === null) {
    return {
      kind: 'message',
      message: {
        messageId: ownId,
        threadId: threadRoot({ references, inReplyTo, messageId: ownId }),
        subject,
        occurredAt: headerDate ?? opts.receivedAt,
        from: outerFrom,
        forwarder: null,
        participants,
        to,
        cc,
        bcc: addresses(parsed.bcc).filter(notMailbox),
        body: text.trim(),
        forwarded: false,
        attachments,
        mime: stored,
      },
      sentAs,
    }
  }

  const messageId =
    original.messageId ?? derivedMessageId(original, subject, text, ownId)
  return {
    kind: 'message',
    message: {
      messageId,
      threadId: threadRoot({
        references: original.references,
        inReplyTo: original.inReplyTo,
        messageId,
      }),
      subject,
      occurredAt: original.date ?? headerDate ?? opts.receivedAt,
      from: original.from,
      forwarder: outerFrom,
      participants,
      to,
      cc,
      bcc: [],
      body: text.trim(),
      forwarded: true,
      attachments,
      mime: stored,
    },
    sentAs: null,
  }
}

/** The header the Gmail plugin repeats the host's Message-ID under. */
const SPACES_ID =
  /^x-spaces-message-id:[ \t]*<?(spaces-[^<>\s@]+@[^<>\s@]+)>?[ \t]*$/im

/**
 * The Message-ID this workspace minted for a message it sent through the
 * mailbox, read from the copy's headers; null on any other mail.
 * - Gmail replaces `Message-ID` with its own and keeps this header, so the
 *   minted id is the only thing the send can find its outgoing row by.
 * - Only the mailbox's own mail is believed: anyone can write a header.
 */
export function mintedIdOf(
  raw: Uint8Array | string,
  from: string | null,
  mailbox: string,
): string | null {
  if (from === null || from.toLowerCase() !== mailbox.toLowerCase()) return null
  const text = Buffer.from(raw).toString('latin1')
  const end = text.search(/\r?\n\r?\n/)
  // A long header may arrive folded onto a second line.
  const head = (end === -1 ? text : text.slice(0, end)).replace(
    /\r?\n[ \t]+/g,
    ' ',
  )
  const id = SPACES_ID.exec(head)?.at(1) ?? null
  // The send minted a clean id, so one Postgres would refuse is not its; a
  // repaired one would never match the send's row.
  return id === null || storableText(id) !== id ? null : id
}

/**
 * A stable id for an original whose block printed none: the same original
 * forwarded twice, or by two partners, hashes alike. The `.invalid` TLD (RFC
 * 2606) says in the column itself that no mail server minted it. Without a
 * date line the body after the block joins the hash, so two different mails
 * from one sender under one subject stay two rows.
 */
export function derivedMessageId(
  original: ForwardedBlock,
  subject: string | null,
  text: string,
  wrapperId: string,
): string {
  if (original.from === null) return wrapperId
  const parts = [
    original.from.email,
    original.date?.toISOString() ?? '',
    (subject ?? '').replace(/\s+/g, ' ').trim().toLowerCase(),
  ]
  if (original.date === null) parts.push(text.replace(/\s+/g, ' ').trim())
  const hash = createHash('sha256').update(parts.join('\n')).digest('hex')
  return `fwd-${hash.slice(0, 40)}@forwarded.invalid`
}

function referencesOf(raw: ParsedMail['references']): Array<string> {
  if (raw === undefined) return []
  const list = Array.isArray(raw) ? raw : [raw]
  return list.flatMap((r) => messageIdList(r))
}

function addresses(
  field: AddressObject | Array<AddressObject> | undefined,
): Array<Address> {
  if (field === undefined) return []
  const objects = Array.isArray(field) ? field : [field]
  return objects.flatMap((o) =>
    o.value.flatMap((a) => {
      const members = a.group ?? [a]
      return members.flatMap((m) => {
        // Cleaned before the empty check: an address is an identity.
        const email = storableText(m.address ?? '').toLowerCase()
        return email === '' ? [] : [{ email, name: m.name || null }]
      })
    }),
  )
}

function dedupe(list: ReadonlyArray<Address | null>): Array<Address> {
  const seen = new Set<string>()
  const out: Array<Address> = []
  for (const a of list) {
    if (a === null || seen.has(a.email)) continue
    seen.add(a.email)
    out.push(a)
  }
  return out
}

/**
 * The Date header's instant, or null when the header is absent, empty or no
 * instant. mailparser hands back the moment of parsing for a Date it cannot
 * read, so `parsed.date` alone cannot tell; the header line decides, and a
 * readable one keeps mailparser's own instant. mailparser keeps the last
 * Date line, so this reads the last too.
 */
function dateHeaderOf(parsed: ParsedMail): Date | null {
  const line = parsed.headerLines.filter((h) => h.key === 'date').at(-1)
  if (line === undefined) return null
  const colon = line.line.indexOf(':')
  const value =
    colon < 0
      ? ''
      : line.line
          .slice(colon + 1)
          .replace(/\r?\n[ \t]+/g, ' ')
          .trim()
  if (value === '' || Number.isNaN(new Date(value).getTime())) return null
  return parsed.date ?? null
}

/** A header's raw value, by lowercase name; null when absent. */
function rawHeader(parsed: ParsedMail, name: string): string | null {
  const line = parsed.headerLines.find((h) => h.key === name)
  if (line === undefined) return null
  const colon = line.line.indexOf(':')
  return colon < 0 ? '' : line.line.slice(colon + 1).trim()
}
