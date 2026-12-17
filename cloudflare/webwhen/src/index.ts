import { checkHealth, type HealthEnv } from "./watch/health";

export { JudgeAgent } from "./agent/runtime";
export { DeliverWorkflow } from "./deliver/workflow";
export { WatchAgent } from "./watch/agent";

export default {
  async fetch(): Promise<Response> {
    return new Response("Not found", { status: 404 });
  },
  async scheduled(controller: ScheduledController, env: HealthEnv, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(checkHealth(env, controller.scheduledTime));
  },
} satisfies ExportedHandler<HealthEnv>;
