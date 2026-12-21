import { z } from 'zod';
import { assertCustomerOrderOwner } from '../auth/middleware.js';
import type { AuthUser } from '../auth/types.js';
import type { Clock } from '../common/clock.js';
import { AppError } from '../common/errors.js';
import { classifyDelay, type DelayReason } from './delay-classifier.js';
import type { LlmClient } from './llm.js';
import {
  runGetOrderTimelineTool,
  runGetOrderTool,
  runGetRiderLocationAndEtaTool,
  type SupportOrderDetails,
  type SupportRepository,
  type SupportRiderEtaDetails,
} from './tools.js';

export const supportAskSchema = z.object({
  order_id: z.string().uuid().optional(),
  question: z.string().trim().min(1).max(1000),
});

export type SupportAskInput = z.infer<typeof supportAskSchema>;

export interface SupportAskResponse {
  order_id: string;
  answer: string;
  fallback: boolean;
  note?: string;
  tools_used: string[];
  data: {
    order: SupportOrderDetails | null;
    rider: SupportRiderEtaDetails | null;
    timeline_count: number;
  };
}

export interface AdminDelayReasonItem {
  order_id: string;
  reason: DelayReason;
  evidence: Record<string, unknown>;
  explanation: string;
  fallback: boolean;
}

function buildDeterministicAnswer(
  order: SupportOrderDetails | null,
  rider: SupportRiderEtaDetails | null,
  timelineCount: number,
): string {
  if (!order) {
    return 'Order data is not available.';
  }

  const parts: string[] = [
    `Order ${order.order_id} is currently ${order.status} (payment: ${order.payment_status}, total: ${order.total}).`,
  ];

  if (rider?.eta_seconds !== null && rider?.eta_seconds !== undefined) {
    const mins = Math.max(1, Math.round(rider.eta_seconds / 60));
    parts.push(
      `Assigned rider ${rider.rider_id} is approximately ${mins} minute(s) away from the ${rider.next_stop} (${rider.distance_meters}m).`,
    );
  } else if (rider?.missing_reason) {
    parts.push(rider.missing_reason);
  } else {
    parts.push('Rider location and ETA are not available yet.');
  }

  parts.push(`Timeline contains ${timelineCount} recorded event(s).`);
  return parts.join(' ');
}

function buildDeterministicDelayExplanation(
  reason: DelayReason,
  evidence: Record<string, unknown>,
): string {
  switch (reason) {
    case 'PAYMENT_DELAY':
      return `Payment was delayed (${JSON.stringify(evidence)}).`;
    case 'RESTAURANT_PREP_DELAY':
      return `Restaurant preparation exceeded 15 minutes (${JSON.stringify(evidence)}).`;
    case 'NO_RIDER_AVAILABLE':
      return `No rider was available while the order waited in READY state (${JSON.stringify(evidence)}).`;
    case 'RIDER_ACCEPT_TIMEOUT':
      return `One or more rider offers timed out before acceptance (${JSON.stringify(evidence)}).`;
    case 'SLOW_DELIVERY':
      return `Delivery transit exceeded 25 minutes (${JSON.stringify(evidence)}).`;
    case 'ON_TIME':
      return `Order is within normal SLA thresholds (${JSON.stringify(evidence)}).`;
  }
}

export interface SupportServiceOptions {
  llmClient?: LlmClient | null;
  clock: Clock;
}

export class SupportService {
  constructor(
    private readonly repo: SupportRepository,
    private readonly options: SupportServiceOptions,
  ) {}

  async ask(actor: AuthUser, input: SupportAskInput): Promise<SupportAskResponse> {
    let targetOrderId = input.order_id;
    if (!targetOrderId) {
      const latest = await this.repo.getLatestActiveOrderForCustomer(actor.id);
      if (!latest) {
        throw new AppError(404, 'ORDER_NOT_FOUND', 'No active order found for this customer');
      }
      targetOrderId = latest.id;
    }

    const orderRecord = await this.repo.getOrderById(targetOrderId);
    if (!orderRecord) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found', { order_id: targetOrderId });
    }
    assertCustomerOrderOwner(actor, orderRecord.customer_id);

    const [orderData, riderData, timeline] = await Promise.all([
      runGetOrderTool(this.repo, targetOrderId),
      runGetRiderLocationAndEtaTool(this.repo, targetOrderId),
      runGetOrderTimelineTool(this.repo, targetOrderId),
    ]);

    const llm = this.options.llmClient;
    if (llm) {
      try {
        const llmRes = await llm.answerWithTools({
          orderId: targetOrderId,
          question: input.question,
          tools: {
            get_order: (id) => runGetOrderTool(this.repo, id),
            get_rider_location_and_eta: (id) => runGetRiderLocationAndEtaTool(this.repo, id),
            get_order_timeline: (id) => runGetOrderTimelineTool(this.repo, id),
          },
        });
        return {
          order_id: targetOrderId,
          answer: llmRes.answer,
          fallback: false,
          tools_used: llmRes.toolsUsed,
          data: {
            order: orderData,
            rider: riderData,
            timeline_count: timeline.length,
          },
        };
      } catch {
        // Fall through to deterministic answer built strictly from tool data.
        return {
          order_id: targetOrderId,
          answer: buildDeterministicAnswer(orderData, riderData, timeline.length),
          fallback: true,
          note: 'LLM unavailable; returning deterministic answer from live tool data.',
          tools_used: ['get_order', 'get_rider_location_and_eta', 'get_order_timeline'],
          data: {
            order: orderData,
            rider: riderData,
            timeline_count: timeline.length,
          },
        };
      }
    }

    return {
      order_id: targetOrderId,
      answer: buildDeterministicAnswer(orderData, riderData, timeline.length),
      fallback: true,
      note: 'GEMINI_API_KEY is not configured; returning deterministic answer from live tool data.',
      tools_used: ['get_order', 'get_rider_location_and_eta', 'get_order_timeline'],
      data: {
        order: orderData,
        rider: riderData,
        timeline_count: timeline.length,
      },
    };
  }

  async getAdminDelayReasons(limit: number = 50): Promise<{ orders: AdminDelayReasonItem[] }> {
    const now = this.options.clock.now();
    const rows = await this.repo.listRecentOrdersWithEvents(limit);
    const llm = this.options.llmClient;

    const results: AdminDelayReasonItem[] = [];
    for (const { order, events } of rows) {
      // Label is ALWAYS rule-based.
      const classification = classifyDelay(order, events, now);
      let explanation = buildDeterministicDelayExplanation(
        classification.reason,
        classification.evidence,
      );
      let fallback = true;

      if (llm && classification.reason !== 'ON_TIME') {
        try {
          explanation = await llm.explainDelay(classification);
          fallback = false;
        } catch {
          // Keep deterministic explanation if LLM fails.
        }
      }

      results.push({
        order_id: classification.order_id,
        reason: classification.reason,
        evidence: classification.evidence,
        explanation,
        fallback,
      });
    }

    return { orders: results };
  }
}
