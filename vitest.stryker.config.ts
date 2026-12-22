import { mergeConfig } from 'vitest/config'
import base from './vitest.config'

export default mergeConfig(base, {
  test: {
    environmentMatchGlobs: [
      ['src/lib/assessment/**', 'node'],
      ['src/app/api/**', 'node'],
      ['tests/api/**', 'node'],
    ],
    exclude: ['src/lib/assessment/__tests__/simulation.test.ts'],
  },
})
