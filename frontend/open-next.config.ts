import { defineCloudflareConfig } from '@opennextjs/cloudflare'
import r2IncrementalCache from '@opennextjs/cloudflare/overrides/incremental-cache/r2-incremental-cache'
import doQueue from '@opennextjs/cloudflare/overrides/queue/do-queue'

// ISR pages (/explore, /tasks/[id], marketing) are cached in R2 and
// revalidated in the background through the Durable Object queue. No tag
// cache: nothing calls revalidateTag or revalidatePath.
export default defineCloudflareConfig({
  incrementalCache: r2IncrementalCache,
  queue: doQueue,
})
