import { SIM_OWNER } from '../harness/sim.ts'
import { expect, test } from '../harness/fixtures.ts'

const HOUR = 60 * 60 * 1000
const start = Date.now() - 24 * HOUR
const iso = (ms: number) => new Date(ms).toISOString()

const EVENT = 'evt-tidewater-intro'
const TITLE = 'Tidewater Robotics — intro'

/**
 * A meeting and its notes, end to end. The owner pastes a recorder key on
 * You › Meeting notes and shares one folder. Then the calendar shows a call
 * with a founder nobody has met and the recorder holds its note: the calendar
 * sync makes the meeting, the company and the person, and the recorder sync
 * puts the write-up on that same meeting.
 */

test('a calendar event becomes a meeting on the company, and the recorder’s note joins it', async ({
  sim,
  simPage,
}) => {
  await simPage.goto(`${sim.url}/settings/meeting-notes`)
  await simPage.getByLabel('Granola API key').fill('grn_fake_member_key')
  await simPage.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(simPage.getByRole('checkbox', { name: 'Deals' })).toBeVisible()
  // Each tick saves by itself; the next waits for the first to show.
  await simPage.getByRole('checkbox', { name: 'Deals' }).click()
  await expect(simPage.getByRole('checkbox', { name: 'Deals' })).toBeChecked()
  // Another recorder on the page has a Transcript tick of its own: this is
  // the one in the account that holds the Deals folder.
  const transcript = simPage
    .locator('div', {
      has: simPage.getByRole('checkbox', { name: 'Deals' }),
    })
    .filter({ has: simPage.getByRole('button', { name: 'Disconnect' }) })
    .last()
    .getByRole('checkbox', { name: 'Transcript' })
  await transcript.click()
  await expect(transcript).toBeChecked()

  sim.world([
    {
      provider: 'calendar',
      op: 'put',
      event: {
        id: EVENT,
        iCalUID: `${EVENT}@google.com`,
        status: 'confirmed',
        summary: TITLE,
        start: { dateTime: iso(start) },
        end: { dateTime: iso(start + HOUR / 2) },
        organizer: { email: SIM_OWNER.email, self: true },
        attendees: [
          {
            email: SIM_OWNER.email,
            responseStatus: 'accepted',
            self: true,
            organizer: true,
          },
          {
            email: 'kiran@tidewater.example',
            displayName: 'Kiran Rao',
            responseStatus: 'accepted',
          },
        ],
      },
    },
    {
      provider: 'granola',
      op: 'put',
      note: {
        id: 'not_tidewater_intro',
        title: TITLE,
        createdAt: iso(start),
        updatedAt: iso(start + HOUR),
        deletedAt: null,
        folderIds: ['fld_deals'],
        calendarEvent: {
          calendarEventId: EVENT,
          start: iso(start),
          end: iso(start + HOUR / 2),
        },
        attendees: [
          { email: SIM_OWNER.email, name: SIM_OWNER.name },
          { email: 'kiran@tidewater.example', name: 'Kiran Rao' },
        ],
        summary:
          '## Tidewater Robotics\n- Hull-cleaning robots for container ports\n- Two paid pilots, raising 3M\n- Send the pilot data by Friday',
        privateNotes: 'Sharp on unit economics. Check the port contracts.',
        transcript: [
          { speaker: 'Kiran Rao', text: 'We have two paid pilots running.' },
          { speaker: SIM_OWNER.name, text: 'Send the pilot data by Friday.' },
        ],
      },
    },
  ])
  await sim.run('plugin.google-calendar.sync')
  await sim.run('plugin.granola.sync')

  const found = await sim.db(async (client) => ({
    meetings: (
      await client.query<{
        note_id: string | null
        recorders: number
        body: string | null
      }>(
        `select i.note_id,
                coalesce(jsonb_array_length(i.meta -> 'recorder_events'), 0) as recorders,
                n.body_md as body
           from interaction i left join note n on n.entity_id = i.note_id
          where i.kind = 'meeting' and i.meta ->> 'calendar_event_id' = $1`,
        [EVENT],
      )
    ).rows,
    company: (
      await client.query<{ id: string }>(
        `select id from entity where kind = 'company' and canonical_name = 'Tidewater'`,
      )
    ).rows.at(0),
    people: (
      await client.query<{ canonical_name: string }>(
        `select canonical_name from entity where kind = 'person'`,
      )
    ).rows.map((r) => r.canonical_name),
  }))

  // One meeting for the event, and the recorder's note on it: not a second
  // meeting beside it.
  expect(found.meetings).toHaveLength(1)
  const meeting = found.meetings.at(0)
  expect(meeting?.recorders).toBe(1)
  expect(meeting?.body).toContain('Hull-cleaning robots for container ports')
  expect(found.company, 'the company').toBeDefined()
  expect(found.people).toContain('Kiran Rao')

  await simPage.goto(
    `${sim.url}/companies/${found.company?.id}?tab=interactions`,
  )
  const row = simPage.locator('li[data-thread]', { hasText: TITLE })
  await expect(row).toBeVisible()
  await expect(row).toContainText('Kiran Rao')
})
