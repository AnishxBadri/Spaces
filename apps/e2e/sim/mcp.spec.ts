import type { Page } from '@playwright/test'
import { SIM_OWNER } from '../harness/sim.ts'
import { expect, test } from '../harness/fixtures.ts'

const SUBJECT = 'Quantaloom — cryogenic control chips'

/** Mint a token on Settings › API tokens and read it off the one screen that shows it. */
async function mintToken(
  page: Page,
  url: string,
  name: string,
  readOnly: boolean,
) {
  await page.goto(`${url}/settings/tokens`)
  await page.getByRole('button', { name: 'New token', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'New token' })
  await dialog.getByLabel('Name').fill(name)
  if (readOnly) await dialog.getByText('Read only', { exact: true }).click()
  await dialog.getByRole('button', { name: 'Create token' }).click()
  const token = await dialog.locator('code').first().innerText()
  await dialog.getByRole('button', { name: 'Done' }).click()
  return token
}

/** One MCP request over the endpoint an assistant would be pointed at. */
function agent(url: string, token: string) {
  let id = 0
  const send = async (method: string, params: unknown) => {
    const res = await fetch(`${url}/api/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    })
    const text = await res.text()
    return { status: res.status, text }
  }
  return {
    send,
    tool: (name: string, args: Record<string, unknown>) =>
      send('tools/call', { name, arguments: args }),
  }
}

/**
 * An assistant pointed at the fund over MCP, on a token its person minted.
 * It reads what that person can, offers a memory that waits in Review until
 * the person takes it, writes a task at once, and is held to its token: a
 * read-only one writes nothing, and no token opens nothing.
 */
test('an assistant on a token reads the fund and proposes, and a read-only one cannot', async ({
  sim,
  simPage: page,
}) => {
  sim.world([
    {
      provider: 'gmail',
      op: 'deliver',
      message: {
        id: 'm-quantaloom-1',
        threadId: 't-quantaloom-1',
        labelIds: ['INBOX', 'UNREAD'],
        messageId: 'quantaloom-1@mail.quantaloom.example',
        from: 'Hema Chopra <hema@quantaloom.example>',
        to: [SIM_OWNER.email],
        subject: SUBJECT,
        body: 'Hi Arjun, we make control chips that run at four kelvin, for qubit readout.',
      },
    },
  ])
  await sim.run('plugin.gmail.sync')

  const token = await mintToken(page, sim.url, 'Research agent', false)
  const mcp = agent(sim.url, token)
  const hello = await mcp.send('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'northlight-research-agent', version: '1.0.0' },
  })
  expect(hello.status).toBe(200)

  /** A tool's answer as the assistant reads it: the text of its one content block. */
  const said = async (
    who: ReturnType<typeof agent>,
    name: string,
    args: Record<string, unknown>,
  ) => {
    const out = await who.tool(name, args)
    expect(out.status, name).toBe(200)
    const body: unknown = JSON.parse(out.text)
    const text: unknown = Reflect.get(
      Reflect.get(Reflect.get(Object(body), 'result') ?? {}, 'content')?.[0] ??
        {},
      'text',
    )
    return typeof text === 'string' ? text : ''
  }

  // It reads what its person can: the company the email made, by name, and
  // what the fund knows about it.
  expect(await said(mcp, 'search_records', { query: 'Quantaloom' })).toContain(
    '"kind":"company","name":"Quantaloom"',
  )
  expect(await said(mcp, 'get_context', { entity: 'Quantaloom' })).toContain(
    'quantaloom.example',
  )
  expect(await said(mcp, 'list_spaces', {})).toContain('outline')

  // A memory is offered, never written: it waits for its person.
  const MEMORY = 'We do not lead rounds above five million.'
  await said(mcp, 'propose_memory', {
    text: MEMORY,
    for: 'fund',
    because: 'Arjun said the fund never leads above five million.',
  })
  expect(await said(mcp, 'list_proposals', { status: 'open' })).toContain(
    MEMORY,
  )
  expect(
    await said(mcp, 'list_proposals', { status: 'accepted' }),
  ).not.toContain(MEMORY)
  await page.goto(`${sim.url}/review`)
  const card = page.getByText(`Remember for the fund: "${MEMORY}"`)
  await expect(card).toBeVisible()
  await expect(
    page.getByText('Proposed over MCP by token Research agent'),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Remember', exact: true }).click()
  await expect(card).toBeHidden()
  // The accept can be undone for a few seconds, and is written when that
  // window closes: the assistant sees it accepted only then.
  await expect
    .poll(() => said(mcp, 'list_proposals', { status: 'accepted' }), {
      timeout: 30_000,
    })
    .toContain(MEMORY)
  // From then on it is part of what the fund knows about any record.
  expect(
    await said(mcp, 'get_context', {
      entity: 'Quantaloom',
      task: 'Should we lead this round?',
    }),
  ).toContain(MEMORY)

  // A task is small enough to be written at once, and is on the Tasks page.
  const TASK = 'Ask Quantaloom for the four-kelvin test data'
  expect(await said(mcp, 'create_task', { text: TASK })).toContain('Written')
  await page.goto(`${sim.url}/tasks`)
  await expect(page.getByText(TASK)).toBeVisible()

  // A read-only token reads the same and is refused both kinds of write.
  const reader = agent(sim.url, await mintToken(page, sim.url, 'Reader', true))
  expect(
    await said(reader, 'search_records', { query: 'Quantaloom' }),
  ).toContain('Quantaloom')
  expect(
    await said(reader, 'propose_memory', {
      text: 'A read-only token wrote this.',
      for: 'fund',
      because: 'It should not be able to.',
    }),
  ).toBe('This token is read-only.')
  expect(
    await said(reader, 'create_task', { text: 'A read-only token made this' }),
  ).toBe('This token is read-only.')

  // And no token is no door at all.
  const stranger = await agent(sim.url, 'spk_not_a_token').tool(
    'search_records',
    { query: 'Quantaloom' },
  )
  expect(stranger.status).toBe(401)
  expect(stranger.text).not.toContain('Quantaloom')
})
