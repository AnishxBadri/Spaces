import { Link, useRouter } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  SETTINGS_LINK,
  SettingsGroup,
  SettingsRow,
  SettingsSection,
  SettingsState,
} from './settings-section'
import { ProviderMark } from '#/components/provider-mark'
import { useSettingsDraft } from './settings-form'
import { pluginAnchor } from '#/components/integrations/registry-pane'
import { Button } from '#/components/ui/button'
import { Checkbox } from '#/components/ui/checkbox'
import { Input } from '#/components/ui/input'
import { useClock } from '#/components/clock'
import { formatWhen } from '@spaces/core/format'
import { KEYED_PROVIDERS } from '@spaces/core/providers/keyed'
import type { MeetingNotesView, RecorderAccountView } from '#/lib/server-fns'
import {
  connectRecorderKey,
  disconnectConnection,
  saveRecorderSettings,
} from '#/lib/server-fns'

/**
 * Settings → You → Meeting notes: the reader's recorders, each a
 * key they pasted for their own account.
 * - A folder tick is the share decision: a ticked folder's notes are shared
 *   with the workspace, and a note outside every ticked folder is never read.
 *   A provider with no folders shares everything its key reads, and says so.
 * - Ticks and opt-ins apply at once with a toast; the key is a typed field in
 *   the page's Save bar, write-only.
 */
export function MeetingNotesSection({ view }: { view: MeetingNotesView }) {
  return (
    <SettingsSection title="Meeting notes">
      <SettingsGroup label="Recorders">
        {view.accounts.length === 0 ? (
          <p className="border-b border-rule px-(--inset) py-3 text-label text-graphite">
            No recorders connected.
          </p>
        ) : (
          view.accounts.map((account) => (
            <RecorderAccount key={account.connectionId} account={account} />
          ))
        )}
        {view.providers.map((p) => (
          <ConnectKey key={p.provider} provider={p} />
        ))}
      </SettingsGroup>
    </SettingsSection>
  )
}

function statusOf(
  account: RecorderAccountView,
  now: string,
): {
  text: string
  error: boolean
} {
  if (account.status === 'error')
    return {
      text: account.errorReason ?? 'Needs a new key',
      error: true,
    }
  if (account.status === 'revoked') return { text: 'Revoked', error: true }
  return {
    text:
      account.lastSyncAt === null
        ? 'Connected · not synced yet'
        : `Synced ${formatWhen(account.lastSyncAt, now)}`,
    error: false,
  }
}

type RecorderSettings = {
  folderIds: Array<string>
  typedNotes: boolean
  transcript: boolean
}

function settingsOf(account: RecorderAccountView): RecorderSettings {
  return {
    folderIds: (account.folders ?? []).filter((f) => f.ticked).map((f) => f.id),
    typedNotes: account.typedNotes,
    transcript: account.transcript,
  }
}

function RecorderAccount({ account }: { account: RecorderAccountView }) {
  const router = useRouter()
  const { now } = useClock()
  const [pending, setPending] = useState(false)
  const entry = KEYED_PROVIDERS[account.provider]
  const label = entry.label
  const status = statusOf(account, now)
  // Each change builds on the settings as the reader last left them, not on
  // the render it was clicked in, and the saves run one after another. Two
  // changes made before the first save returns then both land, and the last
  // save to arrive carries every change.
  const latest = useRef(settingsOf(account))
  const queue = useRef<Promise<void>>(Promise.resolve())
  const inFlight = useRef(0)
  useEffect(() => {
    if (inFlight.current === 0) latest.current = settingsOf(account)
  }, [account])

  function change(
    edit: (settings: RecorderSettings) => RecorderSettings,
    done: string,
  ) {
    const next = edit(latest.current)
    latest.current = next
    inFlight.current += 1
    setPending(true)
    queue.current = queue.current.then(async () => {
      try {
        await saveRecorderSettings({
          data: { connectionId: account.connectionId, ...next },
        })
        toast(done)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Could not save')
      }
      inFlight.current -= 1
      if (inFlight.current === 0) setPending(false)
      // Also after a refusal, so the page settles on what the server holds.
      // Nothing here may reject, or every later save in the queue is skipped.
      try {
        await router.invalidate()
      } catch (err) {
        toast.error(err instanceof Error ? err.message : 'Could not reload')
      }
    })
  }

  function tickFolder(id: string, name: string, next: boolean) {
    change(
      (s) => ({
        ...s,
        folderIds: next
          ? [...s.folderIds.filter((f) => f !== id), id]
          : s.folderIds.filter((f) => f !== id),
      }),
      next
        ? `${name} shared with the workspace`
        : `${name} unshared · its notes leave on the next sync`,
    )
  }

  async function disconnect() {
    setPending(true)
    try {
      await disconnectConnection({
        data: { connectionId: account.connectionId },
      })
      toast(`${label} disconnected · its notes are removed`)
      await router.invalidate()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not disconnect')
      setPending(false)
    }
  }

  return (
    <div className="flex flex-col">
      <div className="flex min-h-12 items-center gap-3.5 border-b border-rule px-(--inset) py-2">
        <ProviderMark brand={account.provider} />
        <div className="flex min-w-0 flex-1 items-baseline gap-2.5">
          <span className="shrink-0 text-body text-foreground">{label}</span>
          <span className="truncate mono text-micro text-graphite">
            {account.email}
          </span>
        </div>
        <span title={status.text} className="flex w-56 shrink-0">
          <SettingsState tone={status.error ? 'bad' : 'ok'}>
            {status.text}
          </SettingsState>
        </span>
        <Button
          size="sm"
          variant="outline"
          disabled={pending}
          aria-label={`Disconnect ${label}`}
          onClick={() => void disconnect()}
        >
          Disconnect
        </Button>
      </div>
      {entry.folders === null ? (
        <SettingsRow label="Sharing">
          <span className="text-label text-graphite">
            Every meeting this key reads is shared with the workspace.
          </span>
        </SettingsRow>
      ) : (
        <SettingsRow
          label="Folders"
          hint="Notes in a ticked folder are shared with the workspace."
        >
          {account.folders === null ? (
            <span className="text-label text-graphite">
              {account.foldersError ?? 'Could not list the folders'}
            </span>
          ) : account.folders.length === 0 ? (
            <span className="text-label text-graphite">No folders.</span>
          ) : (
            account.folders.map((folder) => (
              <label
                key={folder.id}
                className="flex cursor-pointer items-center gap-1.5 text-ui"
              >
                <Checkbox
                  checked={folder.ticked}
                  disabled={pending}
                  aria-label={folder.name}
                  onCheckedChange={(next) =>
                    tickFolder(folder.id, folder.name, next)
                  }
                />
                {folder.name}
              </label>
            ))
          )}
        </SettingsRow>
      )}
      <SettingsRow label="Also fetch" hint="Only you see these.">
        {entry.typedNotes ? (
          <label className="flex cursor-pointer items-center gap-1.5 text-ui">
            <Checkbox
              checked={account.typedNotes}
              disabled={pending}
              aria-label={`${label} typed notes`}
              onCheckedChange={(next) =>
                change(
                  (s) => ({ ...s, typedNotes: next }),
                  next ? 'Typed notes on' : 'Typed notes off',
                )
              }
            />
            Typed notes
          </label>
        ) : null}
        <label className="flex cursor-pointer items-center gap-1.5 text-ui">
          <Checkbox
            checked={account.transcript}
            disabled={pending}
            aria-label={`${label} transcript`}
            onCheckedChange={(next) =>
              change(
                (s) => ({ ...s, transcript: next }),
                next ? 'Transcripts on' : 'Transcripts off',
              )
            }
          />
          Transcript
        </label>
      </SettingsRow>
    </div>
  )
}

const LINK = SETTINGS_LINK

/** A provider the reader can add: their key, or what stands in the way. */
function ConnectKey({
  provider,
}: {
  provider: MeetingNotesView['providers'][number]
}) {
  const router = useRouter()
  const { draft, set } = useSettingsDraft({ key: '' }, async (next) => {
    if (next.key.trim() === '') return next
    const { email } = await connectRecorderKey({
      data: { provider: provider.provider, key: next.key },
    })
    toast(`${provider.label} connected · ${email}`)
    void router.invalidate()
    return { key: '' }
  })
  return (
    <SettingsRow label={`Add ${provider.label}`}>
      {provider.offer === 'connect' ? (
        <Input
          aria-label={`${provider.label} API key`}
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={draft.key}
          onChange={(e) => set('key', e.target.value)}
          placeholder={`Paste your key · ${provider.keyHint}`}
          className="w-72 mono"
        />
      ) : provider.offer === 'install' ? (
        <Link
          to="/settings/plugins"
          hash={pluginAnchor(provider.plugin)}
          className={LINK}
        >
          Install ›
        </Link>
      ) : (
        <span className="text-label text-graphite">
          {provider.offer === 'ask' ? 'Ask an admin' : 'Not available yet'}
        </span>
      )}
    </SettingsRow>
  )
}
