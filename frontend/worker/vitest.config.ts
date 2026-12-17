import { defineConfig } from 'vitest/config'

// The Worker's tests run in workerd through Miniflare, which needs Node 22.
// `npm run test:worker`; CI runs it in the build job after the Node 22 setup.
export default defineConfig({
  test: { root: 'worker', include: ['*.test.ts'], environment: 'node' },
})
