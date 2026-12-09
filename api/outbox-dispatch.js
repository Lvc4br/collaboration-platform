import { handleSchedule } from "@vercel/schedules";
import { runOutboxDispatch } from "../apps/server/src/outbox-dispatch.js";

export const POST = handleSchedule(async (metadata) => {
  const result = await runOutboxDispatch({ executionId: metadata.executionId });
  console.info("Outbox schedule completed.", {
    executionId: metadata.executionId,
    claimed: result.claimed ?? 0,
    published: result.published ?? 0,
    retried: result.retried ?? 0,
    deadLettered: result.deadLettered ?? 0,
    skipped: result.skipped ?? false
  });
});
