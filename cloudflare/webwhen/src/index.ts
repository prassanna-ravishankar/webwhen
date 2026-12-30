import { type ApiEnv, handleApi } from "./api/app";
import { alertCheckFailed, checkHealth, type HealthEnv } from "./watch/health";
import { seedIfRequested } from "./watch/seed";

export { JudgeAgent } from "./agent/runtime";
export { DeliverWorkflow } from "./deliver/workflow";
export { WatchAgent } from "./watch/agent";

type Env = ApiEnv & HealthEnv;

export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleApi(req, env, ctx);
  },
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    // A pending seed request first, so the health check sees its wakes; the
    // health check runs whatever the seed did.
    ctx.waitUntil(
      seedIfRequested(env)
        .catch((e) => console.error(JSON.stringify({ event: "watch_seed_failed", error: String(e).slice(0, 500) })))
        .finally(() =>
          checkHealth(env, controller.scheduledTime).catch(async (e) => {
            console.error(JSON.stringify({ event: "watch_health_failed", error: String(e).slice(0, 500) }));
            await alertCheckFailed(env, e, controller.scheduledTime);
          }),
        ),
    );
  },
} satisfies ExportedHandler<Env>;
