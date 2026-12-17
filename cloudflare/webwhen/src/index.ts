import { type ApiEnv, handleApi } from "./api/app";
import { checkHealth, type HealthEnv } from "./watch/health";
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
    // A pending seed request first, so the health check sees its wakes.
    ctx.waitUntil(seedIfRequested(env).then(() => checkHealth(env, controller.scheduledTime)));
  },
} satisfies ExportedHandler<Env>;
