import { defineConfig } from 'vitest/config'

// Unit tests only: the HTTP tests use a local stub server, never Docker or the running services.
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
  },
})
