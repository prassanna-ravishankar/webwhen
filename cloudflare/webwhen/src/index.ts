import { type ApiEnv, handleApi } from "./api/app";
import { checkHealth, type HealthEnv } from "./watch/health";

export { JudgeAgent } from "./agent/runtime";
export { DeliverWorkflow } from "./deliver/workflow";
export { WatchAgent } from "./watch/agent";

type Env = ApiEnv & HealthEnv;

export default {
  fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleApi(req, env, ctx);
  },
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(checkHealth(env, controller.scheduledTime));
  },
} satisfies ExportedHandler<Env>;
