import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'drizzle-kit'

// Anchored to this file, not to cwd: `.env.local` stays at the workspace root
// while drizzle-kit runs with cwd = packages/db. Getting this wrong is silent
// — DATABASE_URL is simply undefined and drizzle-kit reports a connection it
// never had. `loadEnvFile` leaves a key already set alone, so the shell
// beats both files and `.env.local` beats `.env`.
for (const name of ['.env.local', '.env']) {
  const file = fileURLToPath(new URL(`../../${name}`, import.meta.url))
  if (existsSync(file)) process.loadEnvFile(file)
}

export default defineConfig({
  out: './drizzle',
  schema: './src/schema/index.ts',
  dialect: 'postgresql',
  dbCredentials: {
    url: process.env.DATABASE_URL!,
  },
})
