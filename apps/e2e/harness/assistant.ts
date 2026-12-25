import type { Page } from '@playwright/test'

/**
 * An assistant pointed at the instance over MCP, on a token its person
 * minted: what a member's own AI client is to the app.
 */

/** Mint a token on Settings › API tokens and read it off the one screen that shows it. */
export async function mintToken(
  page: Page,
  url: string,
  name: string,
  readOnly: boolean,
): Promise<string> {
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

export type Assistant = {
  /** One JSON-RPC request over the endpoint an assistant is pointed at. */
  readonly send: (
    method: string,
    params: unknown,
  ) => Promise<{ readonly status: number; readonly text: string }>
  /** A tool call's raw answer. */
  readonly tool: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{ readonly status: number; readonly text: string }>
  /**
   * A tool's answer as the assistant reads it: the text of its one content
   * block. Throws when the endpoint refuses the request itself.
   */
  readonly say: (name: string, args: Record<string, unknown>) => Promise<string>
  /** The handshake every client opens with. */
  readonly hello: (client: string) => Promise<number>
}

export function assistant(url: string, token: string): Assistant {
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
    return { status: res.status, text: await res.text() }
  }
  const tool = (name: string, args: Record<string, unknown>) =>
    send('tools/call', { name, arguments: args })
  return {
    send,
    tool,
    say: async (name, args) => {
      const out = await tool(name, args)
      if (out.status !== 200)
        throw new Error(`[assistant] ${name} answered ${String(out.status)}`)
      const body: unknown = JSON.parse(out.text)
      const text: unknown = Reflect.get(
        Reflect.get(
          Reflect.get(Object(body), 'result') ?? {},
          'content',
        )?.[0] ?? {},
        'text',
      )
      return typeof text === 'string' ? text : ''
    },
    hello: async (client) =>
      (
        await send('initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: client, version: '1.0.0' },
        })
      ).status,
  }
}
