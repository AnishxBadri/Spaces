import { fileURLToPath } from 'node:url'
import { expect, test } from '../../harness/fixtures.ts'
import type { Page, Request } from '@playwright/test'

/**
 * Upload → preview, in a real browser, against the image built for this
 * commit. It is also the image smoke, because the app under test is the
 * composed container.
 *
 * A file's row names it as a link to its page, `/files/<id>`; a plain
 * click opens the same view as the file's window over the record, in the
 * record's own address (`?modal=file&id=`). Either way the preview is an
 * app route that fetches the bytes, never the browser sent to the blob.
 *
 * It leans on a property the preview surface already has:
 *
 *   DOCX  the preview shows the text the *worker* extracted, so one upload
 *         proves the upload, the blob write, the pg-boss enqueue, extraction
 *         in the worker and the preview.
 *   PDF   pdf.js draws to a canvas client-side, and the browser never
 *         navigates to the blob — while the download route still answers
 *         `attachment` + `application/octet-stream`, because echoing an
 *         upload's own content type would be stored XSS on the app's origin.
 *
 * Serial: both specs file into the one company the first creates.
 */
test.describe.configure({ mode: 'serial' })

const fixture = (name: string) =>
  fileURLToPath(new URL(`../../fixtures/${name}`, import.meta.url))

const DOCX = { file: 'smoke-memo.docx', marker: 'wombatsmoke-7c2e' }
const PDF = { file: 'smoke-deck.pdf' }
const COMPANY = 'Image Smoke Holdings'

let companyUrl = ''

/**
 * Every request the page makes that leaves the app's own origin. The run
 * must fetch nothing from the network — fixtures are committed, and a
 * preview that reached for a CDN (pdf.js fonts or its worker, say) would
 * break on an offline install. Asserted empty at the end of each spec.
 */
function offOrigin(page: Page, imageUrl: string): string[] {
  const origin = new URL(imageUrl).origin
  const seen: string[] = []
  page.on('request', (r) => {
    const url = r.url()
    if (url.startsWith('data:') || url.startsWith('blob:')) return
    if (new URL(url).origin !== origin) seen.push(url)
  })
  return seen
}

async function openCompany(page: Page, imageUrl: string) {
  if (companyUrl === '') {
    await page.goto(`${imageUrl}/companies`)
    // An empty list offers the create in its body, as the `Companies` row;
    // a list with companies offers it in the header.
    await page
      .getByRole('button', { name: 'New company' })
      .or(page.getByRole('button', { name: 'Companies', exact: true }))
      .first()
      .click()
    const form = page.getByRole('dialog')
    await form.getByLabel('Name', { exact: true }).fill(COMPANY)
    await form.getByRole('button', { name: 'Create company' }).click()
    await expect(form).toHaveCount(0)
    await page.getByRole('link', { name: COMPANY }).first().click()
    await expect(page).toHaveURL(/\/companies\/[0-9a-f-]{36}$/)
    companyUrl = page.url()
  } else {
    await page.goto(companyUrl)
  }
}

/** A filed row's name: a link to the file's page, not to its bytes. */
const fileLink = (page: Page, file: string) =>
  page.getByRole('link', { name: file, exact: true })

/**
 * Opens a filed row in the file's window and returns the window. The click
 * stays on the record's path: only the search names the window.
 */
async function openFile(page: Page, file: string) {
  const here = new URL(page.url()).pathname
  await fileLink(page, file).click()
  await expect(page).toHaveURL(/[?&]modal=file&id=[0-9a-f-]{36}/)
  expect(new URL(page.url()).pathname).toBe(here)
  return page.getByRole('dialog')
}

/**
 * The Files tab's own input. The add row holds the Upload button and the
 * tab's root the hidden input beside it (`RecordFiles`), so the input is
 * found through the tab, not as the button's sibling.
 */
async function upload(page: Page, file: string) {
  // A click that lands before hydration hits server-rendered markup and does
  // nothing, so click until the tab is the selected one.
  const tab = page.getByRole('tab', { name: /^Files/ })
  await expect(async () => {
    await tab.click()
    await expect(tab).toHaveAttribute('aria-selected', 'true', {
      timeout: 1_000,
    })
  }).toPass()
  await page
    .getByRole('button', { name: 'Upload', exact: true })
    .locator('xpath=ancestor::div[2]//input[@type="file"]')
    .setInputFiles(fixture(file))
  // Filed: the row's name links to the file's page in the app, never to
  // the blob route.
  await expect(fileLink(page, file)).toHaveAttribute(
    'href',
    /^\/files\/[0-9a-f-]{36}$/,
  )
}

test('a DOCX previews the text the worker extracted from it', async ({
  adminPage: page,
  imageUrl,
}) => {
  const external = offOrigin(page, imageUrl)
  await openCompany(page, imageUrl)
  await upload(page, DOCX.file)
  // The row says "reading text." until the worker has written the text;
  // the tab polls, and the row changes on its own.
  await expect(page.getByText('reading text.')).toHaveCount(0, {
    timeout: 60_000,
  })
  const dialog = await openFile(page, DOCX.file)
  await expect(dialog.getByText(DOCX.marker)).toBeVisible()
  expect(external).toEqual([])
})

test('a PDF previews on a canvas, never as a navigation, and downloads as an opaque attachment', async ({
  adminPage: page,
  imageUrl,
}) => {
  const external = offOrigin(page, imageUrl)
  await openCompany(page, imageUrl)
  // The path, not the URL: `upload` opens the Files tab, which `?tab=` names.
  const here = new URL(page.url()).pathname

  // Every request that touches a blob, and whether the browser treated it
  // as a navigation — the preview must only ever fetch() the bytes.
  const blobRequests: Request[] = []
  page.on('request', (r) => {
    if (r.url().includes('/api/blob/')) blobRequests.push(r)
  })

  await upload(page, PDF.file)
  const dialog = await openFile(page, PDF.file)
  // The page's slot carries the name; pdf.js draws on the canvas inside it.
  const canvas = dialog
    .getByRole('img', { name: `${PDF.file}, page 1`, exact: true })
    .locator('canvas')
  await expect(canvas).toBeVisible()
  // Drawn, not just mounted: pdf.js sizes the backing store when it renders.
  await expect
    .poll(() => canvas.evaluate((c: HTMLCanvasElement) => c.width))
    .toBeGreaterThan(0)
  expect(new URL(page.url()).pathname).toBe(here)
  expect(blobRequests.length).toBeGreaterThan(0)
  expect(blobRequests.filter((r) => r.isNavigationRequest())).toEqual([])
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)

  // The row's Download goes through the signed blob route. The browser gets
  // a download, not a page, and the headers are the rule.
  const response = page.waitForResponse(
    (r) => r.url().includes('/api/blob/') && r.request().method() === 'GET',
  )
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: `More for ${PDF.file}` }).click()
  await page.getByRole('menuitem', { name: 'Download' }).click()
  const res = await response
  expect(res.headers()['content-type']).toBe('application/octet-stream')
  expect(res.headers()['content-disposition']).toMatch(/^attachment;/)
  expect((await download).suggestedFilename()).toBe(PDF.file)
  expect(new URL(page.url()).pathname).toBe(here)
  expect(external).toEqual([])
})
