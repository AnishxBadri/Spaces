import { SIM_OWNER } from '../harness/sim.ts'
import { expect, test } from '../harness/fixtures.ts'

const MINUTE = 60 * 1000
const start = Date.now() - 20 * 60 * MINUTE
const iso = (ms: number) => new Date(ms).toISOString()

const EVENT = 'evt-kaveri-photonics-intro'
const TITLE = 'Kaveri Photonics — first call'
const FOUNDER = { name: 'Leela Naidu', email: 'leela@kaveriphotonics.example' }

/**
 * A second recorder beside the first. Fathom names no calendar event, so its
 * write-up has to find the meeting by when it was and who was on it: the
 * owner pastes a Fathom key on You › Meeting notes, the calendar shows a call,
 * Fathom holds its recording, and the write-up lands on that one meeting.
 */
test('a Fathom recording joins the meeting it was, by time and attendees', async ({
  sim,
  simPage,
}) => {
  await simPage.goto(`${sim.url}/settings/meeting-notes`)
  await simPage.getByLabel('Fathom API key').fill('fth_fake_member_key')
  await simPage.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(simPage.getByText(/Fathom connected/)).toBeVisible()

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
        end: { dateTime: iso(start + 30 * MINUTE) },
        organizer: { email: SIM_OWNER.email, self: true },
        attendees: [
          {
            email: SIM_OWNER.email,
            responseStatus: 'accepted',
            self: true,
            organizer: true,
          },
          {
            email: FOUNDER.email,
            displayName: FOUNDER.name,
            responseStatus: 'accepted',
          },
        ],
      },
    },
    {
      provider: 'fathom',
      op: 'put',
      meeting: {
        recordingId: 880142,
        title: TITLE,
        createdAt: iso(start + 35 * MINUTE),
        scheduledStart: iso(start),
        scheduledEnd: iso(start + 30 * MINUTE),
        // Joined two minutes late, as people do.
        recordingStart: iso(start + 2 * MINUTE),
        recordingEnd: iso(start + 31 * MINUTE),
        invitees: [{ name: FOUNDER.name, email: FOUNDER.email }],
        recordedBy: {
          name: SIM_OWNER.name,
          email: SIM_OWNER.email,
          team: 'Investing',
        },
        transcript: [
          {
            speaker: FOUNDER.name,
            email: FOUNDER.email,
            text: 'Our interconnect is in two fabs for qualification.',
            timestamp: '00:03:10',
          },
          {
            speaker: SIM_OWNER.name,
            text: 'Send the qualification data when it lands.',
            timestamp: '00:21:45',
          },
        ],
        summary:
          '## Kaveri Photonics\n- Photonic interconnects for inference clusters\n- In qualification at two fabs\n- Raising a 5M seed',
        actionItems: [
          {
            description: 'Send the qualification data',
            timestamp: '00:21:45',
            assignee: { name: FOUNDER.name, email: FOUNDER.email },
          },
        ],
        highlights: [],
      },
    },
  ])
  await sim.run('plugin.google-calendar.sync')
  await sim.run('plugin.fathom.sync')

  const meetings = await sim.db(
    async (client) =>
      (
        await client.query<{
          recorders: number
          body: string | null
          event: string | null
        }>(
          `select coalesce(jsonb_array_length(i.meta -> 'recorder_events'), 0) as recorders,
                  n.body_md as body,
                  i.meta ->> 'calendar_event_id' as event
             from interaction i left join note n on n.entity_id = i.note_id
            where i.kind in ('meeting', 'call') and i.occurred_at between $1 and $2`,
          [iso(start - 5 * MINUTE), iso(start + 5 * MINUTE)],
        )
      ).rows,
  )
  // One meeting, the calendar's, carrying the recording's write-up: not a
  // call born beside it.
  expect(meetings).toHaveLength(1)
  const meeting = meetings.at(0)
  expect(meeting?.event).toBe(EVENT)
  expect(meeting?.recorders).toBe(1)
  expect(meeting?.body).toContain('Photonic interconnects for inference')
  expect(await sim.failedRuns()).toEqual([])
})
