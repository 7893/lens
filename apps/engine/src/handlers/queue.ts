import { ProcessorBindings, IngestionTask, Logger, createTrace } from '@lens/shared';

function isWorkflowAlreadyExistsError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('instance.already_exists') || message.toLowerCase().includes('already exists');
}

export async function handleQueue(batch: MessageBatch<IngestionTask>, env: ProcessorBindings): Promise<void> {
  const logger = new Logger(createTrace('QUEUE'), env.TELEMETRY);
  let dispatched = 0;
  for (const msg of batch.messages) {
    try {
      await env.PHOTO_WORKFLOW.create({
        id: `wf-${msg.body.photoId}`,
        params: msg.body,
      });
      msg.ack();
      dispatched++;
    } catch (error) {
      if (isWorkflowAlreadyExistsError(error)) {
        // Deterministic workflow IDs make duplicate queue deliveries idempotent.
        logger.info(`Workflow already exists, acknowledging duplicate message: ${msg.body.photoId}`);
        msg.ack();
        continue;
      }
      logger.error(`Queue dispatch failed: ${msg.body.photoId}`, error);
      logger.metric('queue_error', [], [msg.body.photoId, msg.body.type, String(error).slice(0, 80)]);
      msg.retry();
    }
  }
  if (dispatched > 0) {
    logger.metric('queue_dispatched', [dispatched, batch.messages.length]);
  }
}
