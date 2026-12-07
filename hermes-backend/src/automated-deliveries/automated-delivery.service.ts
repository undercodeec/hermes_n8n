import {
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AutomatedDelivery,
  AutomatedDeliveryStatus,
  ConversationStatus,
  HandoffStatus,
  MarketingConsentStatus,
  MessageDirection,
  MessageType,
  Prisma,
} from '@prisma/client';
import { randomUUID } from 'crypto';
import { MetaSendError, MetaService } from '../meta/meta.service';
import { whatsappReplyWindow } from '../meta/whatsapp-service-window';
import { PrismaService } from '../prisma/prisma.service';
import { TasksService } from '../tasks/tasks.service';
import { isSingleGenerationCanaryConversation } from '../auto-replies/single-generation-canary.policy';
import { paymentPilotAllows } from '../payments/payment-pilot.policy';
import {
  AutomatedDeliveryBatchResult,
  PrepareAutomatedDeliveryBatch,
} from './automated-delivery.types';

const CLAIM_LEASE_MS = 60_000;
const RECOVERY_INTERVAL_MS = 15_000;
const DECISION_RECOVERY_DELAY_MS = 60_000;
const DECISION_RECOVERY_LIMIT = 10;
const DECISION_MAX_ATTEMPTS = 3;
const OPEN_HANDOFF_STATUSES: HandoffStatus[] = [
  HandoffStatus.PENDING,
  HandoffStatus.ASSIGNED,
  HandoffStatus.IN_PROGRESS,
];
const TERMINAL_STATUSES: AutomatedDeliveryStatus[] = [
  AutomatedDeliveryStatus.CONFIRMED,
  AutomatedDeliveryStatus.REJECTED,
  AutomatedDeliveryStatus.AMBIGUOUS,
  AutomatedDeliveryStatus.SUPPRESSED,
];

type ClaimResult =
  | {
      claimed: true;
      operation: AutomatedDelivery;
      waId: string;
      claimToken: string;
    }
  | { claimed: false; terminal: boolean; reasonCode: string };

type F3DeliveryCaps = {
  mode?: 'HARD' | 'ESTIMATED';
  model?: string;
  targetConversationId?: string;
  maxParts: number;
  upperBoundUsd: number | null;
  validUntil: string;
  serviceWindowExpiresAt: string;
};

@Injectable()
export class AutomatedDeliveryService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(AutomatedDeliveryService.name);
  private recoveryTimer?: NodeJS.Timeout;
  private decisionRecoveryRunning = false;
  private decisionRecoveryCursor?: { updatedAt: Date; id: string };

  constructor(
    private readonly prisma: PrismaService,
    private readonly meta: MetaService,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly tasks?: TasksService,
  ) {}

  async prepareBatch(
    input: PrepareAutomatedDeliveryBatch,
    canaryClaim?: {
      turnId: string;
      processingToken: string;
      generationToken: string;
    },
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      if (canaryClaim) {
        await this.assertCanaryClaim(tx, canaryClaim, input.sourceMessageId);
      }
      await this.prepareBatchInTransaction(tx, input);
    });
  }

  /** Prepare operations atomically with the business state that requires them. */
  async prepareBatchInTransaction(
    tx: Prisma.TransactionClient,
    input: PrepareAutomatedDeliveryBatch,
  ): Promise<void> {
    for (const part of input.parts) {
      const operationKey = `${input.sourceMessageId}:${input.deliveryKind}:${part.partIndex}`;
      await tx.automatedDelivery.upsert({
        where: { operationKey },
        create: {
          operationKey,
          deliveryKind: input.deliveryKind,
          partIndex: part.partIndex,
          conversationId: input.conversationId,
          contactId: input.contactId,
          sourceMessageId: input.sourceMessageId,
          sender: input.sender,
          content: part.content,
          allowHandedOff: input.allowHandedOff,
          metadata: part.metadata as Prisma.InputJsonValue | undefined,
        },
        update: {},
      });
    }
  }

  /** Persist an inference stopped after generation without creating a dispatchable reply. */
  async recordSuppressedInference(
    input: {
      conversationId: string;
      contactId: string;
      sourceMessageId: string;
      reasonCode: string;
      metadata: Record<string, unknown>;
    },
    canaryClaim?: {
      turnId: string;
      processingToken: string;
      generationToken: string;
    },
  ): Promise<void> {
    const operationKey = `${input.sourceMessageId}:HERMES_REPLY:0`;
    const persist = (tx: Prisma.TransactionClient) =>
      tx.automatedDelivery.upsert({
        where: { operationKey },
        create: {
          operationKey,
          deliveryKind: 'HERMES_REPLY',
          partIndex: 0,
          conversationId: input.conversationId,
          contactId: input.contactId,
          sourceMessageId: input.sourceMessageId,
          sender: 'HERMES',
          content: '',
          allowHandedOff: false,
          status: AutomatedDeliveryStatus.SUPPRESSED,
          suppressedAt: new Date(),
          reasonCode: input.reasonCode,
          metadata: input.metadata as Prisma.InputJsonValue,
        },
        update: {},
      });
    if (canaryClaim) {
      await this.prisma.$transaction(async (tx) => {
        await this.assertCanaryClaim(tx, canaryClaim, input.sourceMessageId);
        await persist(tx);
      });
    } else {
      await persist(this.prisma);
    }
  }

  private async assertCanaryClaim(
    tx: Prisma.TransactionClient,
    claim: { turnId: string; processingToken: string; generationToken: string },
    sourceMessageId: string,
  ): Promise<void> {
    await tx.$queryRaw`SELECT id FROM inbound_turns WHERE id = ${claim.turnId} FOR UPDATE`;
    const owner = await tx.inboundTurn.findFirst({
      where: {
        id: claim.turnId,
        status: 'PROCESSING',
        processingToken: claim.processingToken,
        generationToken: claim.generationToken,
        generationSourceMessageId: sourceMessageId,
        generationBlockedAt: null,
      },
      select: { id: true },
    });
    if (!owner) throw new Error('CANARY_GENERATION_CLAIM_LOST');
  }

  async recoverBatch(
    sourceMessageId: string,
    requireF3Caps = false,
  ): Promise<AutomatedDeliveryBatchResult | null> {
    const rows = await this.prisma.automatedDelivery.findMany({
      where: { sourceMessageId },
      orderBy: { partIndex: 'asc' },
    });
    if (!rows.length) return null;
    if (requireF3Caps) {
      const firstCaps = this.f3Caps(rows[0].metadata);
      if (
        !firstCaps ||
        rows.length > firstCaps.maxParts ||
        rows.some(
          (row) =>
            JSON.stringify(this.f3Caps(row.metadata)) !==
            JSON.stringify(firstCaps),
        )
      ) {
        await this.prisma.automatedDelivery.updateMany({
          where: { sourceMessageId, status: AutomatedDeliveryStatus.PREPARED },
          data: {
            status: AutomatedDeliveryStatus.SUPPRESSED,
            suppressedAt: new Date(),
            reasonCode: 'COST_CAP_NOT_ENFORCEABLE',
          },
        });
        return {
          handled: true,
          confirmed: rows.filter(
            (row) => row.status === AutomatedDeliveryStatus.CONFIRMED,
          ).length,
          terminal: true,
          reasonCode: 'COST_CAP_NOT_ENFORCEABLE',
        };
      }
    }
    const result = await this.deliverPreparedBatch(sourceMessageId);
    return { ...result, handled: true };
  }

  /** Only CONFIRMED rows have a persisted Meta wamid; read receipts are irrelevant. */
  async getBatchProgress(sourceMessageId: string) {
    const rows = await this.prisma.automatedDelivery.findMany({
      where: { sourceMessageId, deliveryKind: 'HERMES_REPLY' },
      orderBy: { partIndex: 'asc' },
      select: { partIndex: true, status: true, metadata: true },
    });
    if (!rows.length) return undefined;
    return {
      metadata: rows[0].metadata,
      confirmedPartIndexes: rows
        .filter((row) => row.status === AutomatedDeliveryStatus.CONFIRMED)
        .map((row) => row.partIndex),
    };
  }

  async deliverPreparedBatch(
    sourceMessageId: string,
  ): Promise<AutomatedDeliveryBatchResult> {
    const first = (
      await this.prisma.automatedDelivery.findMany({
        where: { sourceMessageId },
        orderBy: { partIndex: 'asc' },
        take: 1,
        select: { conversationId: true },
      })
    )[0];
    if (!first) return { handled: false, confirmed: 0, terminal: false };
    // Serialize whole batches across workers and replicas. Claiming individual
    // parts alone permits a second turn to interleave between two Meta calls.
    const result = await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${first.conversationId}))`;
        return this.deliverLockedBatch(sourceMessageId);
      },
      { timeout: 360_000 },
    );
    if (result.terminal) await this.requestAmbiguousNousReview(sourceMessageId);
    return result;
  }

  private async requestAmbiguousNousReview(
    sourceMessageId: string,
  ): Promise<void> {
    if (!this.tasks) return;
    const delivery = await this.prisma.automatedDelivery.findFirst({
      where: {
        sourceMessageId,
        deliveryKind: 'HERMES_REPLY',
        status: AutomatedDeliveryStatus.AMBIGUOUS,
      },
      select: { conversationId: true, contactId: true, metadata: true },
    });
    const metadata = delivery?.metadata;
    if (
      !delivery ||
      !metadata ||
      typeof metadata !== 'object' ||
      Array.isArray(metadata) ||
      metadata.conversationEngine !== 'nous_hermes'
    )
      return;
    await this.tasks.requestHermesReview({
      conversationId: delivery.conversationId,
      contactId: delivery.contactId,
      sourceMessageId,
      category: 'PROVIDER_ERROR',
      code: 'NOUS_META_DELIVERY_AMBIGUOUS',
      summary:
        'Entrega Meta incierta; comprobar el resultado antes de responder manualmente.',
    });
  }

  private async deliverLockedBatch(
    sourceMessageId: string,
    onlyOperationId?: string,
  ): Promise<AutomatedDeliveryBatchResult> {
    const operations = await this.prisma.automatedDelivery.findMany({
      where: {
        sourceMessageId,
        ...(onlyOperationId ? { id: onlyOperationId } : {}),
      },
      orderBy: { partIndex: 'asc' },
    });
    if (!operations.length) {
      return { handled: false, confirmed: 0, terminal: false };
    }

    const firstCaps = this.f3Caps(operations[0].metadata);
    if (firstCaps && operations.length > firstCaps.maxParts) {
      await this.prisma.automatedDelivery.updateMany({
        where: { sourceMessageId, status: AutomatedDeliveryStatus.PREPARED },
        data: {
          status: AutomatedDeliveryStatus.SUPPRESSED,
          suppressedAt: new Date(),
          reasonCode: 'COST_CAP_NOT_ENFORCEABLE',
        },
      });
      return {
        handled: true,
        confirmed: 0,
        terminal: true,
        reasonCode: 'COST_CAP_NOT_ENFORCEABLE',
      };
    }

    let confirmed = operations.filter(
      (row) => row.status === AutomatedDeliveryStatus.CONFIRMED,
    ).length;

    // A proof acknowledgement can be terminal (e.g. suppressed during a handoff).
    // A later human decision is a distinct notice, not a continuation of that ack.
    // Still claim it normally: opt-out, handoff and window checks
    // must run again; never retry a terminal decision row itself.
    const decision = operations.some(
      (row) =>
        row.metadata &&
        typeof row.metadata === 'object' &&
        !Array.isArray(row.metadata) &&
        row.metadata.action === 'TRANSFER_DECISION' &&
        row.partIndex === 1,
    );
    for (const operation of operations) {
      if (operation.status === AutomatedDeliveryStatus.CONFIRMED) continue;
      if (TERMINAL_STATUSES.includes(operation.status)) {
        if (
          decision &&
          operation.partIndex === 0 &&
          operation.deliveryKind === 'SYSTEM_NOTICE'
        )
          continue;
        return {
          handled: true,
          confirmed,
          terminal: true,
          reasonCode: operation.reasonCode || operation.status,
        };
      }
      if (
        operation.status === AutomatedDeliveryStatus.DISPATCHING &&
        operation.claimExpiresAt &&
        operation.claimExpiresAt.getTime() > Date.now()
      ) {
        return {
          handled: true,
          confirmed,
          terminal: false,
          reasonCode: 'DELIVERY_IN_PROGRESS',
        };
      }

      const metadata = operation.metadata;
      const paymentNotice =
        operation.deliveryKind === 'SYSTEM_NOTICE' &&
        metadata &&
        typeof metadata === 'object' &&
        !Array.isArray(metadata) &&
        [
          'TRANSFER_INSTRUCTIONS',
          'TRANSFER_STATUS',
          'TRANSFER_PROOF_RECEIVED',
          'TRANSFER_DECISION',
        ].includes(String(metadata.action));
      if (
        paymentNotice &&
        !paymentPilotAllows(
          this.config,
          operation.conversationId,
          operation.contactId,
        )
      ) {
        // Keep the operation prepared for a later explicitly authorized recovery.
        return {
          handled: true,
          confirmed,
          terminal: false,
          reasonCode: 'PAYMENT_PILOT_BLOCKED',
        };
      }

      const claim = await this.claim(operation);
      if (!claim.claimed) {
        return {
          handled: true,
          confirmed,
          terminal: claim.terminal,
          reasonCode: claim.reasonCode,
        };
      }

      // Configuration may have changed while claiming. No Meta call has begun.
      if (
        paymentNotice &&
        !paymentPilotAllows(
          this.config,
          claim.operation.conversationId,
          claim.operation.contactId,
        )
      ) {
        await this.prisma.automatedDelivery.updateMany({
          where: {
            id: claim.operation.id,
            status: AutomatedDeliveryStatus.DISPATCHING,
            claimToken: claim.claimToken,
          },
          data: {
            status: AutomatedDeliveryStatus.PREPARED,
            claimToken: null,
            claimExpiresAt: null,
            dispatchStartedAt: null,
            attempts: { decrement: 1 },
          },
        });
        return {
          handled: true,
          confirmed,
          terminal: false,
          reasonCode: 'PAYMENT_PILOT_BLOCKED',
        };
      }

      try {
        const metadata = claim.operation.metadata;
        const voiceMediaId =
          metadata && typeof metadata === 'object' && !Array.isArray(metadata)
            ? metadata.voiceMediaId
            : undefined;
        const response =
          typeof voiceMediaId === 'string'
            ? await this.meta.sendVoiceNote(claim.waId, voiceMediaId)
            : await this.meta.sendTextMessage(
                claim.waId,
                claim.operation.content,
              );
        const wamid = response.messages[0].id;
        await this.confirm(claim.operation, claim.claimToken, wamid);
        confirmed += 1;
      } catch (error) {
        const result = await this.handleDispatchFailure(
          claim.operation,
          claim.claimToken,
          error,
        );
        if (result.retry) throw error;
        return {
          handled: true,
          confirmed,
          terminal: true,
          reasonCode: result.reasonCode,
        };
      }
    }

    return { handled: true, confirmed, terminal: true };
  }

  async recoverExpiredClaims(now = new Date()): Promise<number> {
    const expired = this.tasks
      ? await this.prisma.automatedDelivery.findMany({
          where: {
            status: AutomatedDeliveryStatus.DISPATCHING,
            claimExpiresAt: { lt: now },
            deliveryKind: 'HERMES_REPLY',
          },
          select: { sourceMessageId: true },
          distinct: ['sourceMessageId'],
        })
      : [];
    const result = await this.prisma.automatedDelivery.updateMany({
      where: {
        status: AutomatedDeliveryStatus.DISPATCHING,
        claimExpiresAt: { lt: now },
      },
      data: {
        status: AutomatedDeliveryStatus.AMBIGUOUS,
        ambiguousAt: now,
        reasonCode: 'CLAIM_EXPIRED',
        claimToken: null,
        claimExpiresAt: null,
      },
    });
    for (const row of expired)
      await this.requestAmbiguousNousReview(row.sourceMessageId);
    return result.count;
  }

  /** Recover only aged transfer decisions, never the proof ack or other batches. */
  async recoverPreparedTransferDecisions(now = new Date()): Promise<void> {
    if (this.decisionRecoveryRunning) return;
    this.decisionRecoveryRunning = true;
    try {
      const cutoff = new Date(now.getTime() - DECISION_RECOVERY_DELAY_MS);
      const where: Prisma.AutomatedDeliveryWhereInput = {
        status: AutomatedDeliveryStatus.PREPARED,
        deliveryKind: 'SYSTEM_NOTICE',
        partIndex: 1,
        metadata: { path: ['action'], equals: 'TRANSFER_DECISION' },
        updatedAt: { lt: cutoff },
      };
      const cursor = this.decisionRecoveryCursor;
      const rows = await this.prisma.automatedDelivery.findMany({
        where: cursor
          ? {
              ...where,
              OR: [
                { updatedAt: { gt: cursor.updatedAt } },
                { updatedAt: cursor.updatedAt, id: { gt: cursor.id } },
              ],
            }
          : where,
        orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
        take: DECISION_RECOVERY_LIMIT,
        select: {
          id: true,
          sourceMessageId: true,
          conversationId: true,
          updatedAt: true,
        },
      });
      const last = rows[rows.length - 1];
      this.decisionRecoveryCursor =
        rows.length === DECISION_RECOVERY_LIMIT
          ? { id: last.id, updatedAt: last.updatedAt }
          : undefined;
      for (const row of rows) {
        try {
          await this.prisma.$transaction(
            async (tx) => {
              const lock = await tx.$queryRaw<Array<{ acquired: boolean }>>`
              SELECT pg_try_advisory_xact_lock(hashtext(${row.conversationId})) AS acquired`;
              if (!lock[0]?.acquired) return;
              const eligible = await tx.automatedDelivery.findMany({
                where: { ...where, id: row.id },
                take: 1,
                select: { id: true },
              });
              if (eligible.length)
                await this.deliverLockedBatch(row.sourceMessageId, row.id);
            },
            { timeout: 360_000 },
          );
        } catch (error: unknown) {
          this.logger.error(
            `No se pudo recuperar una decisión de transferencia: ${this.safeError(error)}`,
          );
        }
      }
    } finally {
      this.decisionRecoveryRunning = false;
    }
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.recoverExpiredClaims();
    this.recoveryTimer = setInterval(() => {
      void this.recoverExpiredClaims().catch((error: unknown) => {
        this.logger.error(
          `No se pudieron recuperar claims vencidos: ${this.safeError(error)}`,
        );
      });
      void this.recoverPreparedTransferDecisions().catch((error: unknown) => {
        this.logger.error(
          `No se pudieron buscar decisiones pendientes: ${this.safeError(error)}`,
        );
      });
    }, RECOVERY_INTERVAL_MS);
    this.recoveryTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.recoveryTimer) clearInterval(this.recoveryTimer);
    this.recoveryTimer = undefined;
  }

  private async claim(operation: AutomatedDelivery): Promise<ClaimResult> {
    const now = new Date();
    const claimToken = randomUUID();
    const claimExpiresAt = new Date(now.getTime() + CLAIM_LEASE_MS);

    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${operation.operationKey}))`;
      const current = await tx.automatedDelivery.findUnique({
        where: { id: operation.id },
      });
      if (!current) {
        return {
          claimed: false,
          terminal: true,
          reasonCode: 'DELIVERY_MISSING',
        };
      }
      if (current.status !== AutomatedDeliveryStatus.PREPARED) {
        return {
          claimed: false,
          terminal: TERMINAL_STATUSES.includes(current.status),
          reasonCode:
            current.reasonCode ||
            (current.status === AutomatedDeliveryStatus.DISPATCHING
              ? 'DELIVERY_IN_PROGRESS'
              : current.status),
        };
      }

      const metadata = current.metadata;
      if (
        current.deliveryKind === 'SYSTEM_NOTICE' &&
        current.partIndex === 1 &&
        metadata &&
        typeof metadata === 'object' &&
        !Array.isArray(metadata) &&
        metadata.action === 'TRANSFER_DECISION' &&
        current.attempts >= DECISION_MAX_ATTEMPTS
      ) {
        await tx.automatedDelivery.updateMany({
          where: {
            id: current.id,
            status: AutomatedDeliveryStatus.PREPARED,
            claimToken: null,
          },
          data: {
            status: AutomatedDeliveryStatus.REJECTED,
            reasonCode: 'TRANSFER_DECISION_RETRY_EXHAUSTED',
          },
        });
        return {
          claimed: false,
          terminal: true,
          reasonCode: 'TRANSFER_DECISION_RETRY_EXHAUSTED',
        };
      }

      if (
        current.deliveryKind === 'HERMES_REPLY' &&
        this.config?.get<string>('NOUS_PILOT_OPERATIONS_ENABLED', 'false') !==
          'true'
      ) {
        const first =
          current.partIndex === 0
            ? current
            : (
                await tx.automatedDelivery.findMany({
                  where: {
                    sourceMessageId: current.sourceMessageId,
                    deliveryKind: 'HERMES_REPLY',
                    partIndex: 0,
                  },
                  take: 1,
                })
              )[0];
        const metadata = first?.metadata;
        if (
          metadata &&
          typeof metadata === 'object' &&
          !Array.isArray(metadata) &&
          metadata.conversationEngine === 'nous_hermes'
        ) {
          await tx.automatedDelivery.updateMany({
            where: {
              sourceMessageId: current.sourceMessageId,
              deliveryKind: 'HERMES_REPLY',
              status: AutomatedDeliveryStatus.PREPARED,
            },
            data: {
              status: AutomatedDeliveryStatus.SUPPRESSED,
              suppressedAt: now,
              reasonCode: 'NOUS_PILOT_STOPPED',
            },
          });
          return {
            claimed: false,
            terminal: true,
            reasonCode: 'NOUS_PILOT_STOPPED',
          };
        }
      }

      const [conversation, contact, handoff, sourceMessage, latestInbound] =
        await Promise.all([
          tx.conversation.findUnique({ where: { id: current.conversationId } }),
          tx.contact.findUnique({ where: { id: current.contactId } }),
          tx.humanHandoff.findFirst({
            where: {
              conversationId: current.conversationId,
              status: { in: OPEN_HANDOFF_STATUSES },
            },
          }),
          tx.message.findUnique({ where: { id: current.sourceMessageId } }),
          tx.message.findFirst({
            where: {
              conversationId: current.conversationId,
              direction: MessageDirection.INBOUND,
            },
            orderBy: { createdAt: 'desc' },
          }),
        ]);

      const caps = this.f3Caps(current.metadata);
      const runNoticeBlocked =
        current.deliveryKind === 'SYSTEM_NOTICE' &&
        this.config?.get<string>('F3_CANARY_RUN_GUARD_ENABLED', 'false') ===
          'true' &&
        isSingleGenerationCanaryConversation(
          this.config,
          current.conversationId,
        );
      const capsReason =
        caps &&
        (!Number.isSafeInteger(caps.maxParts) ||
          current.attempts > 0 ||
          current.partIndex >= caps.maxParts ||
          caps.maxParts < 1 ||
          caps.maxParts > 9 ||
          (caps.mode === 'ESTIMATED'
            ? caps.model !== 'gemini-3.8-flash' ||
              caps.targetConversationId !== current.conversationId ||
              caps.upperBoundUsd !== null
            : typeof caps.upperBoundUsd !== 'number' ||
              !Number.isFinite(caps.upperBoundUsd) ||
              caps.upperBoundUsd > 1) ||
          !Number.isFinite(Date.parse(caps.validUntil)) ||
          Date.parse(caps.validUntil) <= now.getTime() ||
          !Number.isFinite(Date.parse(caps.serviceWindowExpiresAt)) ||
          Date.parse(caps.serviceWindowExpiresAt) <= now.getTime())
          ? 'COST_CAP_NOT_ENFORCEABLE'
          : undefined;
      const reasonCode =
        (runNoticeBlocked ? 'CANARY_RUN_SYSTEM_NOTICE_SUPPRESSED' : null) ||
        capsReason ||
        this.ineligibilityReason({
          current,
          conversation,
          contact,
          handoff,
          sourceMessage,
          latestInbound,
          now,
        });
      if (reasonCode) {
        await tx.automatedDelivery.updateMany({
          where: {
            id: current.id,
            status: AutomatedDeliveryStatus.PREPARED,
            claimToken: null,
          },
          data: {
            status: AutomatedDeliveryStatus.SUPPRESSED,
            suppressedAt: now,
            reasonCode,
          },
        });
        return { claimed: false, terminal: true, reasonCode };
      }

      const claimed = await tx.automatedDelivery.updateMany({
        where: {
          id: current.id,
          status: AutomatedDeliveryStatus.PREPARED,
          claimToken: null,
        },
        data: {
          status: AutomatedDeliveryStatus.DISPATCHING,
          claimToken,
          claimExpiresAt,
          dispatchStartedAt: now,
          attempts: { increment: 1 },
        },
      });
      if (claimed.count !== 1) {
        return {
          claimed: false,
          terminal: false,
          reasonCode: 'DELIVERY_IN_PROGRESS',
        };
      }
      return {
        claimed: true,
        operation: current,
        waId: contact!.waId,
        claimToken,
      };
    });
  }

  private ineligibilityReason(input: {
    current: AutomatedDelivery;
    conversation: { status: ConversationStatus } | null;
    contact: { marketingConsentStatus: MarketingConsentStatus } | null;
    handoff: { id: string } | null;
    sourceMessage: {
      id: string;
      createdAt: Date;
      rawPayload: Prisma.JsonValue;
      inboundTurnId?: string | null;
    } | null;
    latestInbound: {
      id: string;
      createdAt: Date;
      rawPayload: Prisma.JsonValue;
      inboundTurnId?: string | null;
    } | null;
    now: Date;
  }): string | null {
    const {
      current,
      conversation,
      contact,
      handoff,
      sourceMessage,
      latestInbound,
      now,
    } = input;
    if (!conversation || !contact || !sourceMessage || !latestInbound) {
      return 'DELIVERY_CONTEXT_MISSING';
    }
    const metadata = current.metadata;
    const isPaymentDecision =
      metadata &&
      typeof metadata === 'object' &&
      !Array.isArray(metadata) &&
      metadata.action === 'TRANSFER_DECISION';
    const conversationTurnId =
      metadata && typeof metadata === 'object' && !Array.isArray(metadata)
        ? metadata.conversationTurnId
        : undefined;
    if (
      typeof conversationTurnId === 'string' &&
      sourceMessage.inboundTurnId !== conversationTurnId
    ) {
      return 'TURN_ID_MISMATCH';
    }
    if (
      typeof conversationTurnId === 'string' &&
      latestInbound.inboundTurnId &&
      latestInbound.inboundTurnId !== conversationTurnId
    ) {
      return 'NEWER_INBOUND';
    }
    const sourceAt = this.providerTimestamp(sourceMessage);
    const latestAt = this.providerTimestamp(latestInbound);
    if (
      !isPaymentDecision &&
      latestInbound.id !== sourceMessage.id &&
      latestAt.getTime() > sourceAt.getTime()
    ) {
      return 'NEWER_INBOUND';
    }
    if (contact.marketingConsentStatus === MarketingConsentStatus.OPTED_OUT) {
      return 'CONTACT_OPTED_OUT';
    }
    if (handoff && !current.allowHandedOff) return 'HANDOFF_ACTIVE';
    const active = conversation.status === ConversationStatus.ACTIVE;
    const allowedTransition =
      current.allowHandedOff &&
      conversation.status === ConversationStatus.HANDED_OFF;
    if (!active && !allowedTransition) return 'CONVERSATION_NOT_ACTIVE';
    if (!whatsappReplyWindow(latestAt, now).isOpen) {
      return 'WHATSAPP_TEMPLATE_REQUIRED';
    }
    return null;
  }

  private providerTimestamp(message: {
    createdAt: Date;
    rawPayload: Prisma.JsonValue;
  }): Date {
    const raw = message.rawPayload;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const timestamp = raw.timestamp;
      if (typeof timestamp === 'string' || typeof timestamp === 'number') {
        const numeric = Number(timestamp);
        if (Number.isFinite(numeric) && numeric > 0) {
          const millis = numeric < 10_000_000_000 ? numeric * 1000 : numeric;
          const parsed = new Date(millis);
          if (!Number.isNaN(parsed.getTime())) return parsed;
        }
      }
    }
    return message.createdAt;
  }

  private async confirm(
    operation: AutomatedDelivery,
    claimToken: string,
    wamid: string,
  ): Promise<void> {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const current = await tx.automatedDelivery.findUnique({
        where: { id: operation.id },
      });
      if (
        !current ||
        current.status !== AutomatedDeliveryStatus.DISPATCHING ||
        current.claimToken !== claimToken
      ) {
        throw new Error('delivery claim ownership lost');
      }
      const message = await tx.message.create({
        data: {
          conversationId: operation.conversationId,
          contactId: operation.contactId,
          direction: MessageDirection.OUTBOUND,
          sender: operation.sender,
          type:
            current.metadata &&
            typeof current.metadata === 'object' &&
            !Array.isArray(current.metadata) &&
            typeof current.metadata.voiceMediaId === 'string'
              ? MessageType.AUDIO
              : MessageType.TEXT,
          content: operation.content,
          wamid,
          metadata: operation.metadata ?? undefined,
        },
      });
      await tx.automatedDelivery.update({
        where: { id: operation.id },
        data: {
          status: AutomatedDeliveryStatus.CONFIRMED,
          outboundMessageId: message.id,
          wamid,
          confirmedAt: now,
          claimToken: null,
          claimExpiresAt: null,
          reasonCode: null,
        },
      });
    });
  }

  private async handleDispatchFailure(
    operation: AutomatedDelivery,
    claimToken: string,
    error: unknown,
  ): Promise<{ retry: boolean; reasonCode: string }> {
    const now = new Date();
    const metaError = error instanceof MetaSendError ? error : null;
    if (
      !this.f3Caps(operation.metadata) &&
      metaError?.retryable &&
      metaError.providerStatus === 429
    ) {
      await this.prisma.automatedDelivery.updateMany({
        where: {
          id: operation.id,
          status: AutomatedDeliveryStatus.DISPATCHING,
          claimToken,
        },
        data: {
          status: AutomatedDeliveryStatus.PREPARED,
          claimToken: null,
          claimExpiresAt: null,
          reasonCode: metaError.safeCode,
        },
      });
      return { retry: true, reasonCode: metaError.safeCode };
    }

    const rejected =
      !this.f3Caps(operation.metadata) &&
      metaError?.outcome === 'DEFINITIVE_REJECTION';
    const status = rejected
      ? AutomatedDeliveryStatus.REJECTED
      : AutomatedDeliveryStatus.AMBIGUOUS;
    const reasonCode = metaError?.safeCode || 'UNEXPECTED_DISPATCH_FAILURE';
    await this.prisma.automatedDelivery.updateMany({
      where: {
        id: operation.id,
        status: AutomatedDeliveryStatus.DISPATCHING,
        claimToken,
      },
      data: {
        status,
        ...(rejected ? { rejectedAt: now } : { ambiguousAt: now }),
        reasonCode,
        claimToken: null,
        claimExpiresAt: null,
      },
    });
    this.logger.error(`Entrega ${status}: ${reasonCode}`);
    return { retry: false, reasonCode };
  }

  private f3Caps(metadata: unknown): F3DeliveryCaps | undefined {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
      return undefined;
    const caps = (metadata as Record<string, unknown>).f3CapsBudget;
    if (!caps || typeof caps !== 'object' || Array.isArray(caps))
      return undefined;
    return caps as F3DeliveryCaps;
  }

  private safeError(error: unknown): string {
    return error instanceof Error ? error.name : 'UNKNOWN_ERROR';
  }
}
