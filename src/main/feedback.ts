import { z } from 'zod'

const form = z.strictObject({
  title: z
    .string()
    .trim()
    .min(1)
    .regex(/^[^\r\n\0]+$/),
  body: z
    .string()
    .trim()
    .min(1)
    .refine((text) => !text.includes('\0')),
})

export async function openFeedback(input: unknown, open: (url: string) => Promise<void>) {
  const result = form.safeParse(input)
  if (!result.success) throw new Error('Enter an issue title and feedback.')

  const url = new URL('https://github.com/weedeej/widixo-desktop/issues/new')
  url.search = new URLSearchParams(result.data).toString()
  // Electron's Windows shell.openExternal limit applies to the entire encoded URL.
  // https://www.electronjs.org/docs/latest/api/shell#shellopenexternalurl-options
  if (url.href.length > 2081)
    throw new Error('Feedback is too long. Shorten the issue title or feedback and try again.')

  try {
    await open(url.href)
  } catch {
    // Browser errors may include the complete draft URL.
    throw new Error('Could not open GitHub. Check your default browser and try again.')
  }
}
