import {
  Outlet,
  createFileRoute,
  redirect,
  useNavigate,
  useRouter,
} from '@tanstack/react-router'
import { icon } from '#/components/icons'
import { useCallback, useState } from 'react'
import { AppSidebar, CHASSIS_LAYER, NAV_ITEMS } from '#/components/app-sidebar'
import {
  SettingsChassis,
  useSettingsTakeover,
} from '#/components/settings/settings-chassis'
import { KeyboardHelp } from '#/components/keyboard-help'
import { CommandPalette } from '#/components/command-palette'
import { AskDock } from '#/components/ask/ask-dock'
import { toggleAsk } from '#/lib/ask/dock-store'
import { AddFilesInput } from '#/components/files/add-files-input'
import { ComposeWindows } from '#/components/email/compose-windows'
import { FileWindow } from '#/components/files/file-window'
import { TaskWindow } from '#/components/tasks/task-window'
import { Wordmark } from '#/components/wordmark'
import { Toaster } from '#/components/ui/sonner'
import { useHeldDecisionsHost } from '#/lib/held-decisions'
import { setChassisCollapsed, useChassisCollapsed } from '#/lib/chassis-store'
import {
  getSession,
  getWorkspace,
  listDueTaskDays,
  listObjects,
} from '#/lib/server-fns'
import { dueCount, overdueCount } from '#/lib/tasks/due'
import { openNewTask } from '#/lib/tasks/window'
import { dayKey } from '@spaces/core/format'
import { ClockProvider } from '#/components/clock'
import { useHotkeys } from '#/lib/use-hotkey'
import { cn } from '#/lib/utils'

/** Authenticated shell: fixed sidebar, fluid content, Cmd-K and Ask everywhere. */
export const Route = createFileRoute('/_app')({
  beforeLoad: async () => {
    const session = await getSession()
    if (!session) throw redirect({ to: '/login' })
    return { session }
  },
  loader: async () => {
    // Due days ride the shell's loader, so a task saved anywhere (which
    // invalidates the router) moves the sidebar's count too.
    const [workspace, objects, dueDays] = await Promise.all([
      getWorkspace(),
      listObjects(),
      listDueTaskDays(),
    ])
    // The instant every date under the shell is printed against: read once
    // here, so the server render and the hydrated browser agree on it.
    const now = new Date().toISOString()
    return {
      workspace,
      objects: objects.filter((o) => !o.isSystem),
      dueDays,
      now,
    }
  },
  component: AppShell,
})

function AppShell() {
  const { session } = Route.useRouteContext()
  const { workspace, objects, dueDays, now } = Route.useLoaderData()
  const today = dayKey(now)
  const tasksDue = dueCount(dueDays, today)
  const tasksOverdue = overdueCount(dueDays, today)
  const isAdmin = session.user.role === 'admin'
  const [commandOpen, setCommandOpen] = useState(false)
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const collapsed = useChassisCollapsed()
  const [keyboardOpen, setKeyboardOpen] = useState(false)
  const navigate = useNavigate()
  const router = useRouter()
  // Held decisions outlive the page they were made on: the store and its
  // Toaster live here, so navigating neither cancels nor commits early.
  useHeldDecisionsHost(useCallback(() => router.invalidate(), [router]))
  // Settings takes the chassis over; it never folds to marks.
  const onSettings = useSettingsTakeover()
  const narrow = collapsed && !onSettings
  // The keys printed on the chassis: G-chords go, ⌘\ folds it, ? explains.
  useHotkeys([
    ...NAV_ITEMS.map((item): [string, () => void] => [
      item.key.toLowerCase(),
      () => void navigate({ to: item.to }),
    ]),
    ['g ,', () => void navigate({ to: '/settings' })],
    ['mod+\\', () => setChassisCollapsed(!collapsed)],
    // Ask, docked: opens empty or closes, from anywhere.
    ['mod+j', toggleAsk],
    // New task on every page, bound once here so the key never fires twice;
    // a page about a record hands its record to the window itself.
    ['t', () => openNewTask()],
    ['?', () => setKeyboardOpen(true)],
  ])

  return (
    <ClockProvider now={now}>
      <div className="flex min-h-dvh bg-paper">
        {/* Desktop sidebar */}
        {/* Width snaps, never animates: width is not a compositor property.
          The sidebar draws its own hairline edge, so the current row can
          cross it. */}
        <aside
          className={cn(
            'fixed inset-y-0 left-0 hidden md:block',
            CHASSIS_LAYER,
            narrow ? 'w-12' : 'w-58',
          )}
        >
          {onSettings ? (
            <SettingsChassis />
          ) : (
            <AppSidebar
              user={session.user}
              workspaceName={workspace?.name ?? null}
              workspaceLogo={workspace?.logo ?? null}
              objects={objects}
              tasksDue={tasksDue}
              tasksOverdue={tasksOverdue}
              isAdmin={isAdmin}
              onOpenCommand={() => setCommandOpen(true)}
              collapsed={collapsed}
              onToggleCollapsed={() => setChassisCollapsed(!collapsed)}
              onOpenKeyboard={() => setKeyboardOpen(true)}
            />
          )}
        </aside>

        {/* Mobile top bar */}
        <header className="fixed inset-x-0 top-0 z-sticky flex h-12 items-center gap-3 border-b border-hairline bg-paper px-4 md:hidden">
          <button
            type="button"
            aria-label={mobileNavOpen ? 'Close navigation' : 'Open navigation'}
            aria-expanded={mobileNavOpen}
            onClick={() => setMobileNavOpen((v) => !v)}
            className="focus-ring -ml-1 flex size-8 items-center justify-center rounded-md text-graphite hover:bg-bone"
          >
            {mobileNavOpen ? (
              <icon.close className="size-4" />
            ) : (
              <icon.menu className="size-4" />
            )}
          </button>
          <Wordmark />
        </header>

        {/* Mobile nav drawer */}
        {mobileNavOpen ? (
          <div className="fixed inset-0 z-dropdown md:hidden">
            <div
              className="absolute inset-0 bg-foreground/20"
              onClick={() => setMobileNavOpen(false)}
              aria-hidden
            />
            <div className="absolute inset-y-0 top-12 left-0 w-58 shadow-solid">
              <AppSidebar
                drawer
                user={session.user}
                workspaceName={workspace?.name ?? null}
                workspaceLogo={workspace?.logo ?? null}
                objects={objects}
                tasksDue={tasksDue}
                tasksOverdue={tasksOverdue}
                onOpenCommand={() => {
                  setMobileNavOpen(false)
                  setCommandOpen(true)
                }}
                onNavigate={() => setMobileNavOpen(false)}
              />
            </div>
          </div>
        ) : null}

        {/* The ground: under a page's paper head its body is bone to the
          foot of the view, and the page fills the height. */}
        <main
          data-ground="bone"
          className={cn(
            'flex min-w-0 flex-1 flex-col bg-bone pt-12 *:flex-1 md:pt-0',
            narrow ? 'md:pl-12' : 'md:pl-58',
          )}
        >
          <Outlet />
        </main>

        <AskDock />

        <CommandPalette
          open={commandOpen}
          onOpenChange={setCommandOpen}
          objects={objects}
        />
        {/* Mounted once, here: the one file chooser every Upload opens. */}
        <AddFilesInput />
        <ComposeWindows />
        <FileWindow />
        <TaskWindow />
        <KeyboardHelp open={keyboardOpen} onOpenChange={setKeyboardOpen} />
        <Toaster position="bottom-right" />
      </div>
    </ClockProvider>
  )
}
