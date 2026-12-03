import { InjectQueue } from '@nestjs/bullmq';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ConversationStatus,
  AutomatedDeliveryStatus,
  InboundTurn,
  HandoffReason,
  MessageDirection,
  MessageSender,
  MessageType,
  Prisma,
  TaskStatus,
} from '@prisma/client';
import { Queue } from 'bullmq';
import { ConversationEngineService } from '../conversation-engine/conversation-engine.service';
import { NousQueuePendingError } from '../conversation-engine/nous-hermes.engine';
import type { ConversationTurnInput } from '../conversation-engine/conversation-engine.types';
import { MetaMediaUploadError, MetaService } from '../meta/meta.service';
import { HandoffService } from '../handoff/handoff.service';
import { LeadsService } from '../leads/leads.service';
import { PrismaService } from '../prisma/prisma.service';
import { AUTO_REPLY_QUEUE, AutoReplyJobData } from './auto-reply.constants';
import { ConversationGuardService } from '../conversation-guard/conversation-guard.service';
import {
  CommercialProfile,
  HermesResponseDto,
} from '../hermes/dto/hermes-request.dto';
import {
  CommercialPolicyService,
  PendingQuestion,
  requiresComplaintHandoff,
} from '../hermes/commercial-policy.service';
import {
  commercialClauses,
  joinReviewedClauses,
  deliveryQuantitiesIn,
} from '../hermes/commercial-language';
import {
  CommercialAuthorityService,
  CommercialSnapshot,
  commercialSnapshotKnowledge,
} from '../hermes/commercial-authority.service';
import {
  BLACK_FRIDAY_LANDING_POLICY_VERSION,
  isGeneralBlackFridayInquiry,
  mentionsPersonal80Budget,
  recognizesBlackFridayLanding,
  rejectsPromotion,
  requestsAnotherService,
} from '../hermes/black-friday-landing';
import { resolveVerifiedBlackFridayAd } from '../hermes/verified-ad-campaign';
import {
  explicitSalutationPreference,
  isSensitiveGreetingTurn,
  polishCustomerGreeting,
  resolveCustomerSalutation,
} from '../hermes/customer-salutation';
import { continueUnpricedCampaign } from '../hermes/commercial-continuity';
import { projectAttribution } from '../attribution-crm/attribution-crm';
import {
  answerExplicitPriceIfMissing,
  hasAuthorizedMonetaryValue,
  reviewCommercialClaims,
  reconcileCommercialIntent,
} from '../hermes/commercial-claims';
import { monetaryValuesIn } from '../hermes/monetary-values';
import { TasksService } from '../tasks/tasks.service';
import { splitWhatsAppMessage } from './whatsapp-message-splitter';
import {
  asksForBlackFridayDetails,
  blackFridayDetailParts,
  blackFridayGreetingTimeZone,
  blackFridaySpecificAnswer,
} from './black-friday-visual-response';
import { commercialPackageParts } from './commercial-package-response';
import {
  HermesIncidentMetadata,
  safeProviderDiagnostic,
  toIncidentMetadata,
} from '../hermes/hermes-diagnostics';
import {
  appendNativeDiagnostic,
  F3NativeDiagnosticEvent,
  safeNativeEvent,
} from '../hermes/f3-native-diagnostics';
import { AutomatedDeliveryService } from '../automated-deliveries/automated-delivery.service';
import { reviewAgentProposal } from '../conversation-engine/agent-proposal-policy';
import { AGENT_DEFAULT_INTENTS } from '../conversation-engine/agent-output.contract';
import {
  InboundTurnService,
  NOUS_DISPATCH_AMBIGUOUS,
  NOUS_QUEUE_OUTCOME_UNKNOWN,
} from './inbound-turn.service';
import { MeetingsService } from '../integrations/google-calendar/meetings.service';
import { PaymentsService } from '../payments/payments.service';
import { ConversationReviewService } from '../learning/conversation-review.service';
import { LearningRetrievalService } from '../learning/learning-retrieval.service';
import { retrievalEnabledForConversation } from '../learning/retrieval-canary-scope';
import { isSingleGenerationCanaryConversation } from './single-generation-canary.policy';
import { activeCanaryRun } from './canary-run.policy';
import { redactPaymentMessageForAi } from '../payments/payment-message-redaction';
import {
  VoiceProcessingError,
  VoiceService,
  voiceFailureLogDiagnostics,
} from '../voice/voice.service';
import {
  audioFailureCategory,
  audioFailureNotice,
  audioFailureRecoverable,
} from './audio-fallback';

@Injectable()
export class AutoReplyService {
  private readonly logger = new Logger(AutoReplyService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly meta: MetaService,
    private readonly conversationEngine: ConversationEngineService,
    private readonly handoffs: HandoffService,
    private readonly leads: LeadsService,
    private readonly tasks: TasksService,
    private readonly commercialPolicy: CommercialPolicyService,
    private readonly commercialAuthority: CommercialAuthorityService,
    private readonly conversationGuard: ConversationGuardService,
    @InjectQueue(AUTO_REPLY_QUEUE)
    private readonly queue: Queue<AutoReplyJobData>,
    private readonly deliveries: AutomatedDeliveryService,
    @Optional() private readonly inboundTurns?: InboundTurnService,
    @Optional() private readonly voice?: VoiceService,
    @Optional() private readonly meetings?: MeetingsService,
    @Optional() private readonly payments?: PaymentsService,
    @Optional() private readonly learningReviews?: ConversationReviewService,
    @Optional() private readonly learningRetrieval?: LearningRetrievalService,
  ) {}

  async enqueue(data: AutoReplyJobData, messageLength: number): Promise<void> {
    if (this.inboundTurns) {
      const turn = await this.inboundTurns.schedule(data);
      await this.queue.add(
        'send-auto-reply',
        { ...data, inboundTurnId: turn.id },
        {
          jobId: `auto-reply-${data.inboundMessageId}`,
          delay: Math.max(0, turn.dueAt.getTime() - Date.now()),
        },
      );
      return;
    }
    const previousHermesMessage = await this.prisma.message.findFirst({
      where: {
        conversationId: data.conversationId,
        direction: MessageDirection.OUTBOUND,
        sender: MessageSender.HERMES,
      },
      select: { id: true },
    });
    const delay = this.replyDelay(messageLength, !previousHermesMessage);
    await this.queue.add('send-auto-reply', data, {
      jobId: `auto-reply-${data.inboundMessageId}`,
      delay,
    });
    this.logger.debug(
      `Respuesta automática programada para conversación ${data.conversationId} en ${delay}ms`,
    );
  }

  async process(data: AutoReplyJobData): Promise<void> {
    if (data.inboundTurnId && this.inboundTurns) {
      const turn = await this.inboundTurns.claim(data.inboundTurnId);
      if (!turn) {
        const pending = await this.inboundTurns.findPending(data.inboundTurnId);
        if (pending && this.inboundTurns.nextClaimAt(pending) > Date.now()) {
          await this.queue.add('send-auto-reply', data, {
            jobId: `turn-recheck-${pending.id}-${randomUUID()}`,
            delay: Math.max(
              1,
              this.inboundTurns.nextClaimAt(pending) - Date.now() + 1,
            ),
          });
        }
        return;
      }
      try {
        const pending = await this.inboundTurns.messages(turn.id);
        const audio = pending.filter(
          (message) =>
            message.type === MessageType.AUDIO && message.content === '[Audio]',
        );
        if (
          audio.length &&
          this.config.get<string>('F3_CANARY_RUN_GUARD_ENABLED', 'false') ===
            'true' &&
          this.conversationEngine.selectedEngine(data.conversationId) ===
            'gemini_direct' &&
          activeCanaryRun(this.config, data.conversationId)
        ) {
          this.logSkip(data, 'CANARY_AUDIO_REQUIRES_MANUAL_REVIEW');
          await this.inboundTurns.complete(turn.id, turn.processingToken!);
          return;
        }
        if (audio.length) {
          const transcriptionStartedAt = Date.now();
          try {
            if (!this.voice)
              throw new VoiceProcessingError('STT_NOT_CONFIGURED');
            for (const message of audio) {
              const payload = message.rawPayload;
              const mediaId =
                payload &&
                typeof payload === 'object' &&
                !Array.isArray(payload) &&
                payload.audio &&
                typeof payload.audio === 'object' &&
                !Array.isArray(payload.audio) &&
                typeof payload.audio.id === 'string'
                  ? payload.audio.id
                  : undefined;
              if (!mediaId)
                throw new VoiceProcessingError('META_MEDIA_UNAVAILABLE');
              const transcript = await this.voice.transcribe(mediaId);
              await this.prisma.message.update({
                where: { id: message.id },
                data: {
                  content: transcript.text,
                  metadata: {
                    sourceType: 'AUDIO',
                    transcriptionStatus: 'READY',
                    language: transcript.language,
                    confidence: transcript.confidence,
                  },
                },
              });
            }
          } catch (error) {
            const reasonCode =
              error instanceof VoiceProcessingError
                ? error.code
                : 'AUDIO_PROCESSING_FAILED';
            const diagnostics = voiceFailureLogDiagnostics(
              error instanceof VoiceProcessingError
                ? error.diagnostics
                : undefined,
            );
            const category = audioFailureCategory(reasonCode, diagnostics);
            this.logger.warn(
              JSON.stringify({
                event: 'audio_transcription_failed',
                conversationId: data.conversationId,
                inboundMessageId: turn.lastMessageId,
                reasonCode,
                category,
                operationStatus: 'FAILED',
                durationMs: Math.max(0, Date.now() - transcriptionStartedAt),
                occurredAt: new Date().toISOString(),
                recoverable: audioFailureRecoverable(category, diagnostics),
                provider: diagnostics.provider,
                modelId: diagnostics.modelId,
                mimeType: diagnostics.mimeType,
                audioBytes: diagnostics.audioBytes,
                providerHttpStatus: diagnostics.providerHttpStatus,
                providerErrorCode: diagnostics.providerErrorCode,
                transportCode: diagnostics.transportCode,
                requestId: diagnostics.requestId,
                failureKind: diagnostics.failureKind,
              }),
            );
            let contactName: string | null = null;
            try {
              const conversation = await this.prisma.conversation.findUnique({
                where: { id: data.conversationId },
                select: { contact: { select: { name: true } } },
              });
              contactName = conversation?.contact?.name ?? null;
            } catch {
              // A failed name lookup must not prevent the apology.
            }
            const notice = audioFailureNotice(contactName);
            await this.deliveries.prepareBatch({
              deliveryKind: 'SYSTEM_NOTICE',
              conversationId: data.conversationId,
              contactId: data.contactId,
              sourceMessageId: turn.lastMessageId,
              sender: 'SYSTEM',
              allowHandedOff: false,
              parts: [
                {
                  partIndex: 0,
                  content: notice,
                  metadata: {
                    action: 'AUDIO_TRANSCRIPTION_FAILED',
                    conversationTurnId: turn.id,
                    reasonCode,
                  },
                },
              ],
            });
            await this.deliveries.deliverPreparedBatch(turn.lastMessageId);
            await this.inboundTurns.complete(turn.id, turn.processingToken!);
            return;
          }
        }
        const messages = await this.inboundTurns.messages(turn.id);
        await this.processTurn(
          { ...data, inboundMessageId: turn.lastMessageId },
          messages,
          turn,
        );
        await this.inboundTurns.complete(turn.id, turn.processingToken!);
      } catch (error) {
        if (error instanceof NousQueuePendingError) {
          if (
            !(await this.inboundTurns.detachNousWait(
              turn.id,
              turn.processingToken!,
            ))
          )
            throw new Error('NOUS_PENDING_CLAIM_LOST');
          this.logger.warn(
            JSON.stringify({
              event: 'nous_auto_reply_detached',
              turnId: turn.id,
              sourceMessageId: turn.lastMessageId,
            }),
          );
          return;
        }
        await this.inboundTurns.release(turn.id, turn.processingToken!);
        await this.requestBlockedNousReview(turn.id);
        throw error;
      }
      return;
    }
    await this.processTurn(data);
  }

  private async requestBlockedNousReview(turnId: string): Promise<void> {
    if (!this.inboundTurns) return;
    const turn = await this.prisma.inboundTurn.findUnique({
      where: { id: turnId },
    });
    if (
      !turn ||
      ![NOUS_DISPATCH_AMBIGUOUS, NOUS_QUEUE_OUTCOME_UNKNOWN].includes(
        turn.generationBlockReason ?? '',
      )
    )
      return;
    try {
      await this.tasks.requestHermesReview({
        conversationId: turn.conversationId,
        contactId: turn.contactId,
        sourceMessageId: turn.generationSourceMessageId ?? turn.lastMessageId,
        category: 'PROVIDER_ERROR',
        code: turn.generationBlockReason!,
        summary: 'Resultado de Nous incierto; revisar y continuar manualmente.',
      });
      const conversation = await this.prisma.conversation.findUnique({
        where: { id: turn.conversationId },
        select: { status: true },
      });
      if (conversation && conversation.status !== ConversationStatus.CLOSED)
        await this.handoffs.create({
          conversationId: turn.conversationId,
          reason: HandoffReason.INFO_ERROR,
          reasonDetail:
            'Nous no confirmó la generación; requiere atención humana.',
        });
      await this.inboundTurns.markNousReviewed(
        turn.id,
        turn.generationBlockReason!,
      );
    } catch {
      this.logger.warn(
        JSON.stringify({
          event: 'nous_review_task_pending_recovery',
          turnId: turn.id,
        }),
      );
    }
  }

  private async processTurn(
    data: AutoReplyJobData,
    turnMessages?: Awaited<ReturnType<InboundTurnService['messages']>>,
    claimedTurn?: InboundTurn,
  ): Promise<void> {
    const canaryArmed = isSingleGenerationCanaryConversation(
      this.config,
      data.conversationId,
    );
    const canaryRun =
      canaryArmed &&
      this.config.get<string>('F3_CANARY_RUN_GUARD_ENABLED', 'false') ===
        'true' &&
      this.conversationEngine.selectedEngine(data.conversationId) ===
        'gemini_direct'
        ? activeCanaryRun(this.config, data.conversationId)
        : null;
    const inbound = await this.prisma.message.findUnique({
      where: { id: data.inboundMessageId },
      select: {
        id: true,
        content: true,
        createdAt: true,
        rawPayload: true,
        metadata: true,
        wamid: true,
        conversationId: true,
        contactId: true,
        inboundTurnId: true,
      },
    });
    if (
      !inbound ||
      inbound.conversationId !== data.conversationId ||
      (canaryArmed && inbound.contactId !== data.contactId) ||
      (canaryArmed &&
        data.inboundTurnId &&
        inbound.inboundTurnId !== data.inboundTurnId)
    ) {
      this.logSkip(data, 'INBOUND_NOT_FOUND_OR_MISMATCH');
      return;
    }
    const rawCustomerMessage = turnMessages?.length
      ? turnMessages
          .map(
            (message, index) =>
              `[Mensaje ${index + 1}, ${message.type}] ${message.content ?? ''}`,
          )
          .join('\n')
      : inbound.content || '';
    const customerMessage = redactPaymentMessageForAi(rawCustomerMessage);

    if (canaryRun) {
      const existing = await this.prisma.automatedDelivery.findFirst({
        where: { sourceMessageId: inbound.id },
        select: { id: true },
      });
      if (existing) {
        await this.prisma.automatedDelivery.updateMany({
          where: {
            sourceMessageId: inbound.id,
            status: AutomatedDeliveryStatus.PREPARED,
          },
          data: {
            status: AutomatedDeliveryStatus.SUPPRESSED,
            suppressedAt: new Date(),
            reasonCode: 'CANARY_REPLAY_UNCERTAIN',
          },
        });
        this.logSkip(data, 'CANARY_EXISTING_DELIVERY_BATCH');
        return;
      }
    }

    let recovered: Awaited<
      ReturnType<AutomatedDeliveryService['recoverBatch']>
    >;
    try {
      recovered = await this.deliveries.recoverBatch(
        inbound.id,
        canaryArmed &&
          this.config.get<string>('F3_GEMINI_CAPS_ENABLED', 'false') === 'true',
      );
    } finally {
      await this.reconcileDeliveryProfile(data, inbound.id, inbound);
    }
    if (recovered?.handled) {
      if (recovered.reasonCode === 'NOUS_PILOT_STOPPED') {
        await this.requestStoppedNousReview(
          data,
          inbound.id,
          recovered.confirmed,
        );
      }
      await this.payments?.reconcileInstruction(inbound.id);
      this.logSkip(data, 'EXISTING_DELIVERY_BATCH', {
        confirmed: recovered.confirmed,
        terminal: recovered.terminal,
        reasonCode: recovered.reasonCode,
      });
      return;
    }

    if (claimedTurn && claimedTurn.lastMessageId !== inbound.id) {
      this.logSkip(data, 'CANARY_SOURCE_MISMATCH');
      return;
    }
    if (claimedTurn?.generationReservedAt && !claimedTurn.nousResultAt) {
      await this.inboundTurns!.blockAmbiguous(
        claimedTurn.id,
        claimedTurn.processingToken!,
      );
      this.logSkip(data, 'CANARY_BLOCKED_AMBIGUOUS_GENERATION');
      return;
    }
    if (!claimedTurn && inbound.inboundTurnId && this.inboundTurns) {
      const persistedTurn = await this.prisma.inboundTurn.findUnique({
        where: { id: inbound.inboundTurnId },
        select: { generationReservedAt: true },
      });
      if (persistedTurn?.generationReservedAt) {
        this.logSkip(data, 'CANARY_BLOCKED_AMBIGUOUS_GENERATION');
        return;
      }
    }
    if (canaryArmed && !claimedTurn) {
      this.logSkip(data, 'CANARY_TURN_CLAIM_REQUIRED');
      return;
    }

    const conversation = await this.prisma.conversation.findUnique({
      where: { id: data.conversationId },
      include: { contact: true },
    });
    if (!conversation || conversation.status !== ConversationStatus.ACTIVE) {
      this.logSkip(data, 'CONVERSATION_NOT_ACTIVE', {
        status: conversation?.status ?? 'NOT_FOUND',
      });
      return;
    }
    const assignedEngine =
      conversation.metadata &&
      typeof conversation.metadata === 'object' &&
      !Array.isArray(conversation.metadata)
        ? (conversation.metadata as Record<string, unknown>).pilotEngine
        : undefined;
    if (
      assignedEngine !== undefined &&
      assignedEngine !== 'nous_hermes' &&
      assignedEngine !== 'gemini_direct'
    ) {
      this.logSkip(data, 'INVALID_PILOT_ENGINE');
      return;
    }

    // Si el cliente escribió de nuevo durante la pausa, el job más reciente
    // contestará con todo el contexto y este se descarta para no fragmentar el chat.
    if (await this.hasNewerInbound(data.conversationId, inbound)) {
      this.logSkip(data, 'NEWER_INBOUND');
      return;
    }

    // Run ownership precedes every branch able to create a reply or notice.
    if (canaryRun && claimedTurn) {
      const acquired = await this.inboundTurns!.reserveGeneration({
        turnId: claimedTurn.id,
        processingToken: claimedTurn.processingToken!,
        sourceMessageId: inbound.id,
        conversationId: data.conversationId,
        engine: 'gemini_direct',
      });
      if (!acquired) {
        this.logSkip(data, 'CANARY_RUN_RESERVATION_DENIED');
        return;
      }
    }

    const context = await this.buildConversationContext(
      data.contactId,
      data.conversationId,
      turnMessages?.map((message) => message.id) ?? [inbound.id],
    );
    const firstReply =
      !context.recentMessages.some((message) => message.role === 'assistant') &&
      !(await this.prisma.message.findFirst({
        where: { conversationId: data.conversationId, direction: MessageDirection.OUTBOUND },
        select: { id: true },
      }));
    const receivedAt =
      this.providerTimestamp(inbound.rawPayload) ?? inbound.createdAt;
    const verifiedAdCampaign = resolveVerifiedBlackFridayAd({
      currentMetadata: inbound.metadata,
      currentOccurredAt: inbound.createdAt,
      priorMetadata: context.recentAttribution?.metadata,
      priorOccurredAt: context.recentAttribution?.occurredAt,
      conversationMetadata: conversation.metadata,
      conversationCreatedAt: conversation.createdAt,
      now: new Date(),
      config: {
        sourceIds: this.config.get<string>(
          'HERMES_BLACK_FRIDAY_AD_SOURCE_IDS',
          '',
        ),
        fallbackEnabled:
          this.config.get<string>(
            'HERMES_BLACK_FRIDAY_META_AD_FALLBACK_ENABLED',
            'false',
          ) === 'true',
        startsAt: this.config.get<string>(
          'HERMES_BLACK_FRIDAY_CAMPAIGN_STARTS_AT',
          '',
        ),
        endsAt: this.config.get<string>(
          'HERMES_BLACK_FRIDAY_CAMPAIGN_ENDS_AT',
          '',
        ),
      },
    });
    const ignoreHistoricalPromotion =
      !verifiedAdCampaign &&
      (projectAttribution(inbound.metadata).origin !== 'unknown' ||
        projectAttribution(context.recentAttribution?.metadata).origin !==
          'unknown');
    const recentCustomerMessages = context.recentMessages
      .filter((message) => message.role === 'user')
      .map((message) => message.content);
    const recentCampaignCutoff = Date.now() - 7 * 86_400_000;
    const campaignHistory = ignoreHistoricalPromotion
      ? []
      : context.recentCampaignMessages
          .filter(
            (message) => message.occurredAt.getTime() >= recentCampaignCutoff,
          )
          .map((message) => message.content);
    const personal80Budget = mentionsPersonal80Budget(customerMessage);
    const promotionRejected = rejectsPromotion(customerMessage);
    const anotherServiceRequested = requestsAnotherService(customerMessage);
    const blackFridayIdentified =
      !personal80Budget &&
      !promotionRejected &&
      !anotherServiceRequested &&
      (Boolean(verifiedAdCampaign) ||
        recognizesBlackFridayLanding(customerMessage, campaignHistory));
    const generalCampaignInquiry =
      !personal80Budget &&
      !promotionRejected &&
      !anotherServiceRequested &&
      isGeneralBlackFridayInquiry(
        customerMessage,
        campaignHistory,
        Boolean(verifiedAdCampaign),
      );
    const normalizedPromotionMessage = customerMessage
      .toLocaleLowerCase('es')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    const budgetWithCampaignReference =
      personal80Budget &&
      /\b(?:black friday|promocion|oferta)\b/u.test(normalizedPromotionMessage);
    const ambiguousPromotionInquiry =
      !blackFridayIdentified &&
      !promotionRejected &&
      (budgetWithCampaignReference ||
        (/\b(?:promocion|oferta)\b/u.test(normalizedPromotionMessage) &&
          /\b(?:vi|quiero|interesa|conocer|informacion|detalles|incluye|beneficios|caracteristicas|completa)\b/u.test(
            normalizedPromotionMessage,
          )));
    const policy = this.commercialPolicy.analyze(
      customerMessage,
      receivedAt,
      context.commercialProfile?.pendingQuestions,
      {
        conversationHistory: context.recentMessages,
        commercialProfile: context.commercialProfile,
      },
    );
    // Both explicit human requests and service complaints must create a durable
    // handoff before an acknowledgement or any conversation engine response.
    if (policy.requestsHuman || policy.requiresComplaintHandoff) {
      const complaint = policy.requiresComplaintHandoff;
      await this.meetings?.interrupt(data.conversationId);
      this.logger.log(
        JSON.stringify({
          event: 'handoff_requested',
          conversationId: data.conversationId,
          sourceMessageId: inbound.id,
          reason: complaint ? 'COMPLAINT' : 'CUSTOM',
        }),
      );
      await this.handoffs.create(
        {
          conversationId: data.conversationId,
          reason: complaint ? HandoffReason.COMPLAINT : HandoffReason.CUSTOM,
          reasonDetail: complaint
            ? 'El cliente solicitó atención humana por un reclamo sobre el servicio.'
            : /\bquiero contratar\b/iu.test(customerMessage)
              ? 'El cliente expresó interés en contratar; el equipo debe confirmar las condiciones.'
              : 'El cliente solicitó expresamente hablar con una persona.',
        },
        undefined,
        complaint
          ? undefined
          : { sourceMessageId: inbound.id, callRequested: policy.requestsCall },
      );
      let contractingAcknowledgement: string | undefined;
      if (
        !complaint &&
        verifiedAdCampaign &&
        /\bquiero contratar\b/iu.test(customerMessage) &&
        !/\bno\s+quiero contratar\b/iu.test(customerMessage)
      ) {
        const contractSnapshot = await this.commercialAuthority
          .snapshot({
            customerMessage,
            waId: conversation.contact.waId,
            profile: context.commercialProfile,
            productOfInterest: context.productOfInterest,
            recentCustomerMessages: context.recentMessages
              .filter((message) => message.role === 'user')
              .map((message) => message.content),
            priceRequested: false,
            verifiedAdPolicyVersion: verifiedAdCampaign.policyVersion,
            verifiedAd: verifiedAdCampaign,
            ignoreHistoricalPromotion,
          })
          .catch(() => undefined);
        const offer = contractSnapshot?.offers.find(
          (item) =>
            item.promotion &&
            item.policyVersion === BLACK_FRIDAY_LANDING_POLICY_VERSION,
        );
        if (offer) {
          const summary = offer.scope.split(';').slice(0, 2).join(' y ').trim();
          contractingAcknowledgement = `He registrado su interés en contratar ${offer.name}, que incluye ${summary}. Una persona del equipo continuará por este chat para confirmar las condiciones y el siguiente paso. La solicitud está pendiente de asignación; aún no hay contratación ni pago confirmados.`;
        }
      }
      const delivery = await this.sendAndPersist({
        conversationId: data.conversationId,
        contactId: data.contactId,
        sourceMessageId: inbound.id,
        inboundWamid: inbound.wamid,
        content:
          contractingAcknowledgement ??
          (complaint
            ? 'He registrado su reclamo para que lo atienda una persona del equipo. Queda pendiente de asignación.'
            : policy.requestsCall
              ? 'He registrado su solicitud para que un asesor coordine una llamada usando este mismo número de WhatsApp. Está pendiente de asignación y confirmación del horario.'
              : 'He registrado su solicitud para que continúe con una persona del equipo. La conversación queda pendiente de asignación.'),
        metadata: { action: 'HUMAN_HANDOFF_CREATED' },
        allowHandedOff: true,
      });
      if (delivery.confirmed > 0) {
        await this.persistConversationState(data.conversationId, {
          detectedIntent: complaint ? 'reclamo' : 'solicitud_humano',
          nextAction: 'derivar_humano',
        });
      }
      return;
    }
    if (
      this.payments &&
      (await this.payments.maybeSendInstructions({
        conversationId: data.conversationId,
        contactId: data.contactId,
        sourceMessageId: inbound.id,
        text: rawCustomerMessage,
      }))
    )
      return;
    if (
      this.payments &&
      (await this.payments.maybeReplyWithStatus({
        conversationId: data.conversationId,
        contactId: data.contactId,
        sourceMessageId: inbound.id,
        text: customerMessage,
      }))
    )
      return;

    const firstCommercialReply =
      !context.recentMessages.some((message) => message.role === 'assistant') &&
      !promotionRejected &&
      !anotherServiceRequested &&
      !/\b(?:soporte de mi|mi servicio contratado|mi proyecto contratado|reclamo|queja|urgente|emergencia|error|fallo|falla|no funciona|no me interesa (?:la )?(?:promoci[oó]n|oferta|black friday)|no quiero (?:la )?(?:promoci[oó]n|oferta)|rechazo (?:la )?(?:promoci[oó]n|oferta))\b/iu.test(
        customerMessage,
      ) &&
      /\b(?:hola|informaci[oó]n|precio|planes?|p[aá]gina|web|landing|tienda|vender|cobrar|pagos?|negocio|servicios?|proyecto|cotizaci[oó]n|black friday)\b/iu.test(
        customerMessage,
      );
    const initialCampaignInquiry = Boolean(
      (verifiedAdCampaign || firstCommercialReply) &&
      firstCommercialReply &&
      /\b(?:informaci[oó]n|interesa|saber m[aá]s|vi su anuncio)\b/iu.test(
        customerMessage,
      ) &&
      !/\b(?:incluye|dominio|hosting|correos?|seo|soporte|whatsapp|formulario|cu[aá]nto|precio|cuesta|plazo|entrega|tiempo|fecha|tienda online|sitio web|p[aá]gina web|soy|tengo|mi negocio|mi empresa|me dedico)\b/iu.test(
        customerMessage,
      ),
    );
    const commercialSnapshot = await this.commercialAuthority.snapshot({
      customerMessage,
      waId: conversation.contact.waId,
      profile: context.commercialProfile,
      productOfInterest: context.productOfInterest,
      recentCustomerMessages,
      priceRequested: policy.guidance.priceAnswerRequired,
      prioritizeActiveBlackFriday:
        firstCommercialReply && !ambiguousPromotionInquiry && !personal80Budget,
      ...(verifiedAdCampaign &&
      !promotionRejected &&
      !personal80Budget &&
      !anotherServiceRequested
        ? {
            verifiedAdPolicyVersion: verifiedAdCampaign.policyVersion,
            verifiedAd: verifiedAdCampaign,
          }
        : {}),
      ...(ignoreHistoricalPromotion ||
      ambiguousPromotionInquiry ||
      promotionRejected ||
      personal80Budget ||
      anotherServiceRequested
        ? { ignoreHistoricalPromotion: true }
        : {}),
    });
    const activeCampaignOffer = commercialSnapshot.offers.some(
      (offer) =>
        offer.promotion &&
        offer.policyVersion === BLACK_FRIDAY_LANDING_POLICY_VERSION,
    );
    const priorityCampaignInquiry = firstCommercialReply && activeCampaignOffer;
    if (
      (generalCampaignInquiry ||
        initialCampaignInquiry ||
        priorityCampaignInquiry) &&
      (activeCampaignOffer ||
        commercialSnapshot.needsMarketClarification ||
        commercialSnapshot.needsCampaignTariffConfirmation ||
        commercialSnapshot.needsAdMarketConflictClarification)
    ) {
      policy.guidance.priceAnswerRequired = true;
    }
    if (initialCampaignInquiry && activeCampaignOffer) {
      policy.guidance.allowPlanRecommendation = true;
      policy.guidance.allowDiscoveryQuestion = true;
      policy.guidance.interestedPlan = 'LANDING_PAGE';
    }
    policy.guidance.allowPriceAnswer =
      !commercialSnapshot.needsMarketClarification &&
      commercialSnapshot.offers.some(
        (offer) =>
          offer.priceType !== 'QUOTE_REQUIRED' && Boolean(offer.amount),
      );
    const selectedEngine = policy.requestsCall
      ? this.conversationEngine.selectedEngine(
          data.conversationId,
          assignedEngine,
        )
      : undefined;

    if (this.meetings) {
      const meetingReply = await this.meetings.handleTurn({
        conversationId: data.conversationId,
        contactId: data.contactId,
        sourceMessageId: inbound.id,
        text:
          turnMessages?.map((message) => message.content ?? '').join('\n') ??
          customerMessage,
        now: new Date(),
        serviceContext:
          context.productOfInterest ?? context.commercialProfile?.service,
      });
      if (meetingReply.handled && meetingReply.content) {
        await this.sendAndPersist({
          conversationId: data.conversationId,
          contactId: data.contactId,
          sourceMessageId: inbound.id,
          inboundWamid: inbound.wamid,
          content: meetingReply.content,
          metadata: {
            action: 'GOOGLE_CALENDAR_MEETING',
            meetingId: meetingReply.meetingId,
            errorCode: meetingReply.errorCode,
          },
          allowHandedOff: false,
        });
        return;
      }
    }

    if (policy.requestsCall && selectedEngine !== 'nous_hermes') {
      const callback = await this.tasks.requestCallback({
        conversationId: data.conversationId,
        contactId: data.contactId,
        leadId: context.leadId,
        sourceMessageId: inbound.id,
        requestedAt: policy.requestedCallAt,
      });
      const content = policy.requestedCallAt
        ? 'He registrado la solicitud de llamada usando este mismo número de WhatsApp para el horario indicado. Está pendiente de confirmación por el equipo; todavía no está agendada.'
        : 'Claro, podemos coordinar una llamada usando este mismo número de WhatsApp. ¿Qué horario le viene bien?';
      const delivery = await this.sendAndPersist({
        conversationId: data.conversationId,
        contactId: data.contactId,
        sourceMessageId: inbound.id,
        inboundWamid: inbound.wamid,
        content,
        metadata: {
          action: 'CALLBACK_TASK_PENDING',
          taskId: callback.id,
          requestedAt: policy.requestedCallAt?.toISOString(),
        },
        allowHandedOff: false,
      });
      if (delivery.confirmed === 0) return;
      await this.leads.recordCommercialProfileFromConversation({
        contactId: data.contactId,
        conversationId: data.conversationId,
        profile: {
          contactPreference: 'CALL',
          requestedContactTime: policy.requestedCallAt?.toISOString(),
          pendingQuestions: policy.pendingQuestions,
          nextStep: 'Solicitud de llamada pendiente de confirmación',
        },
        sourceMessageId: inbound.id,
      });
      await this.persistConversationState(data.conversationId, {
        detectedIntent: 'agendar_cita',
        nextAction: 'solicitar_confirmacion_reunion',
      });
      return;
    }

    if (
      !claimedTurn?.nousResultAt &&
      !(await this.conversationGuard.consumeAiQuota(data.contactId))
    ) {
      this.logSkip(data, 'AI_QUOTA_EXCEEDED');
      return;
    }

    const startedAt = Date.now();
    await this.showTypingIndicator(inbound.wamid);
    const approvedKnowledge = commercialSnapshotKnowledge(commercialSnapshot);
    const retrievalEnabled = retrievalEnabledForConversation(
      this.config,
      data.conversationId,
    );
    let approvedLearning: Awaited<
      ReturnType<LearningRetrievalService['select']>
    > = [];
    let consideredCount = 0;
    let selectorSelectedCount = 0;
    let selectionFailed = false;
    if (retrievalEnabled) {
      try {
        const selectionContext = {
          customerMessage,
          serviceCode: context.commercialProfile?.service,
          market: commercialSnapshot.market,
          approvedKnowledge,
          traceId: inbound.id,
        };
        const traced = canaryRun
          ? await this.learningRetrieval?.selectWithTrace(selectionContext)
          : undefined;
        const selectedLearning = canaryRun
          ? (traced?.selected ?? [])
          : ((await this.learningRetrieval?.select(selectionContext)) ?? []);
        consideredCount = traced?.consideredCount ?? 0;
        selectorSelectedCount = selectedLearning.length;
        selectionFailed = canaryRun ? (traced?.selectionFailed ?? true) : false;
        // The first live canary permits at most one eligible item. Multiple
        // matches fail closed rather than silently choosing an arbitrary one.
        if (selectedLearning.length === 1) approvedLearning = selectedLearning;
        else if (selectedLearning.length > 1)
          this.logger.warn(
            JSON.stringify({
              event: 'learning_retrieval_canary_multiple_matches',
              selectedCount: selectedLearning.length,
            }),
          );
      } catch {
        selectionFailed = true;
        this.logger.warn(
          JSON.stringify({
            event: 'learning_retrieval_fallback',
            reason: 'SELECTOR_ERROR',
          }),
        );
      }
    }
    if (canaryRun) {
      await appendNativeDiagnostic(this.prisma, inbound.id, {
        stage: 'SELECTED_FOR_CONTEXT',
        consideredCount,
        selectedCount: selectorSelectedCount,
        learningItems: approvedLearning.map(({ id, version }) => ({
          id,
          version,
        })),
        selectionFailed,
        retrievalEnabled,
      });
      if (selectionFailed) {
        this.logSkip(data, 'CANARY_SELECTOR_UNAVAILABLE');
        return;
      }
    }
    if (
      this.config.get<string>('LEARNING_SHADOW_ENABLED', 'false') === 'true'
    ) {
      try {
        await this.learningReviews?.recordShadowMatches({
          conversationId: data.conversationId,
          inboundMessageId: inbound.id,
          customerMessage,
          serviceCode: context.commercialProfile?.service,
          market: commercialSnapshot.market,
          approvedKnowledge,
          ...(retrievalEnabled ? { selectedLearning: approvedLearning } : {}),
          engine: this.conversationEngine.selectedEngine(
            data.conversationId,
            assignedEngine,
          ),
        });
      } catch {
        this.logger.warn(
          'No se pudo registrar la búsqueda de aprendizajes en sombra',
        );
      }
    }
    const canaryBatchClaim =
      canaryArmed && claimedTurn
        ? {
            turnId: claimedTurn.id,
            processingToken: claimedTurn.processingToken!,
            generationToken: claimedTurn.processingToken!,
          }
        : undefined;
    const normalNousClaim =
      !canaryBatchClaim &&
      claimedTurn &&
      this.conversationEngine.selectedEngine(
        data.conversationId,
        assignedEngine,
      ) === 'nous_hermes'
        ? {
            turnId: claimedTurn.id,
            processingToken: claimedTurn.processingToken!,
          }
        : undefined;
    if (canaryBatchClaim && !canaryRun) {
      const acquired = await this.inboundTurns!.reserveGeneration({
        turnId: claimedTurn!.id,
        processingToken: canaryBatchClaim.processingToken,
        sourceMessageId: inbound.id,
        conversationId: data.conversationId,
        engine: this.conversationEngine.selectedEngine(
          data.conversationId,
          assignedEngine,
        ),
      });
      if (!acquired) throw new Error('CANARY_GENERATION_RESERVATION_DENIED');
    }
    const engineInput: ConversationTurnInput = {
      conversationId: data.conversationId,
      ...(assignedEngine ? { assignedEngine } : {}),
      inboundMessageId: inbound.id,
      ...(normalNousClaim ? { normalNousClaim } : {}),
      ...(canaryBatchClaim ? { singleGenerationCanary: canaryBatchClaim } : {}),
      ...(canaryBatchClaim
        ? {
            canaryServiceWindowExpiresAt: new Date(
              receivedAt.getTime() + 86_400_000,
            ).toISOString(),
            canaryReceivedAt: receivedAt.toISOString(),
          }
        : {}),
      customerMessage,
      firstReply,
      approvedContext: {
        contactName: resolveCustomerSalutation(conversation.contact.name).firstName || 'Cliente',
        recentMessages: context.recentMessages.map(({ role, content }) => ({
          role,
          text: content,
        })),
        commercialProfile: context.commercialProfile,
        recentProfileChanges: context.recentProfileChanges,
        approvedKnowledge,
        ...(approvedLearning.length ? { approvedLearning } : {}),
        commercialSnapshot,
        ...(verifiedAdCampaign && activeCampaignOffer
          ? {
              advertisingCampaign: {
                ...verifiedAdCampaign,
                initialInquiry: initialCampaignInquiry,
              },
            }
          : {}),
        handoffActive: false,
        leadStage: context.leadStage,
        productOfInterest: context.productOfInterest,
        conversationSummary: context.conversationSummary,
        contact: {
          id: data.contactId,
          hasUsablePhone: Boolean(conversation.contact.waId),
          hasEmail: Boolean(conversation.contact.email),
        },
        currentIntent: policy.intent,
        conversationGuidance: policy.guidance,
        pendingQuestions: policy.pendingQuestions,
        contactPreference: context.commercialProfile?.contactPreference,
        pendingActions: context.pendingActions,
        recentCompletedActions: context.recentCompletedActions,
        actionCapabilities: {
          callbackTasks: true,
          calendarBooking: false,
          humanHandoff: true,
        },
      },
    };
    const engineResult = claimedTurn?.nousResultAt
      ? await this.inboundTurns!.readNousResult(claimedTurn.id, inbound.id)
      : await this.conversationEngine.respond(engineInput);
    if (!engineResult) throw new Error('NOUS_PERSISTED_RESULT_INVALID');
    if (normalNousClaim && engineResult.diagnostic) {
      await this.inboundTurns!.blockAmbiguous(
        normalNousClaim.turnId,
        normalNousClaim.processingToken,
      );
      const persisted = await this.prisma.inboundTurn.findUnique({
        where: { id: normalNousClaim.turnId },
        select: { status: true, providerDispatchReservedAt: true },
      });
      if (
        persisted?.providerDispatchReservedAt ||
        persisted?.status === 'BLOCKED'
      ) {
        const recovered = await this.deliveries.recoverBatch(inbound.id);
        if (recovered?.handled) {
          if (recovered.reasonCode === 'NOUS_PILOT_STOPPED') {
            await this.requestStoppedNousReview(
              data,
              inbound.id,
              recovered.confirmed,
            );
          }
          return;
        }
        await this.requestBlockedNousReview(normalNousClaim.turnId);
        this.logSkip(data, 'NOUS_DISPATCH_AMBIGUOUS');
        return;
      }
    }
    const deliveryClaim =
      canaryBatchClaim ??
      (normalNousClaim && !engineResult.diagnostic
        ? {
            ...normalNousClaim,
            generationToken: claimedTurn?.nousResultAt
              ? claimedTurn.generationToken!
              : normalNousClaim.processingToken,
          }
        : undefined);
    const recordSuppressedInference = (reasonCode: string) =>
      this.deliveries.recordSuppressedInference(
        {
          conversationId: data.conversationId,
          contactId: data.contactId,
          sourceMessageId: inbound.id,
          reasonCode,
          metadata: {
            conversationEngine: engineResult.engine,
            providerModel: engineResult.providerModel,
            ...(engineResult.promptVersion
              ? { promptVersion: engineResult.promptVersion }
              : {}),
            traceId: engineResult.traceId,
            ...(engineResult.f3NativeDiagnostic
              ? {
                  f3NativeDiagnostic: safeNativeEvent(inbound.id, {
                    ...(engineResult.f3NativeDiagnostic as F3NativeDiagnosticEvent),
                    stage: 'GENERATION_SUPPRESSED',
                  }),
                }
              : {}),
            ...(engineResult.f3CallTrace
              ? {
                  f3CallTrace: {
                    ...engineResult.f3CallTrace,
                    metaPartsPlanned: 0,
                  },
                }
              : {}),
            ...(engineResult.learningExposed?.length
              ? { learningExposed: engineResult.learningExposed }
              : {}),
            ...(data.inboundTurnId
              ? { conversationTurnId: data.inboundTurnId }
              : {}),
          },
        },
        ...(deliveryClaim ? ([deliveryClaim] as const) : ([] as const)),
      );
    if (
      engineResult.engine === 'gemini_direct' &&
      (engineResult.diagnostic?.code === 'INPUT_12000_NOT_ENFORCEABLE' ||
        engineResult.diagnostic?.code === 'COST_CAP_NOT_ENFORCEABLE' ||
        engineResult.diagnostic?.code === 'OUTPUT_1500_NOT_ENFORCEABLE' ||
        engineResult.diagnostic?.code === 'F3_NATIVE_GENERATION_UNAVAILABLE' ||
        (engineResult.f3NativeDiagnostic && engineResult.diagnostic))
    ) {
      await recordSuppressedInference(engineResult.diagnostic.code);
      this.logSkip(data, engineResult.diagnostic.code);
      return;
    }
    if (
      canaryArmed &&
      this.config.get<string>('F3_GEMINI_CAPS_ENABLED', 'false') === 'true' &&
      engineResult.engine === 'gemini_direct' &&
      !engineResult.f3CapsBudget
    ) {
      await recordSuppressedInference('COST_CAP_NOT_ENFORCEABLE');
      this.logSkip(data, 'COST_CAP_NOT_ENFORCEABLE');
      return;
    }
    const response: HermesResponseDto = {
      response: engineResult.replyText,
      tokensUsed: engineResult.usage?.totalTokens,
      costEstimate: engineResult.costEstimate,
      suggestedTags: engineResult.business?.suggestedTags,
      detectedIntent: engineResult.business?.detectedIntent,
      nextAction: engineResult.business?.nextAction,
      decision: engineResult.business?.decision,
      commercialProfile: engineResult.business?.commercialProfile,
      diagnostic: engineResult.diagnostic
        ? safeProviderDiagnostic(engineResult.diagnostic)
        : undefined,
    };
    const isNous = engineResult.engine === 'nous_hermes';
    const reviewedProposal =
      isNous && !response.diagnostic
        ? reviewAgentProposal(
            engineResult,
            customerMessage,
            context.recentMessages
              .filter((message) => message.role === 'user')
              .map((message) => message.content),
            this.csvConfig('HERMES_ALLOWED_TAGS', []),
            context.recentMessages.at(-1)?.role === 'assistant'
              ? context.recentMessages.at(-1)?.content
              : undefined,
          )
        : undefined;
    if (reviewedProposal) {
      response.commercialProfile = reviewedProposal.profilePatch;
      response.suggestedTags = reviewedProposal.tags;
      const allowedIntents = this.csvConfig('HERMES_ALLOWED_INTENTS', [
        ...AGENT_DEFAULT_INTENTS,
      ]);
      if (
        response.detectedIntent &&
        !allowedIntents.includes(response.detectedIntent)
      ) {
        reviewedProposal.rejections.push('INTENT_NOT_ALLOWED');
        response.detectedIntent = undefined;
      }
      // No hay calendario ni operación de cobro: estas afirmaciones nunca son confirmaciones reales.
      const unconfirmedClaim =
        /\b(?:(?:su|la|el)\s+)?(?:cita|reunión|llamada|cotización|propuesta|pago|cobro|reserva)\s+(?:ya\s+)?(?:está|quedó|ha sido)\s+(?:confirmad[oa]|agendad[oa]|reservad[oa]|enviad[oa]|aprobad[oa]|procesad[oa]|realizad[oa])\b/giu;
      if (unconfirmedClaim.test(response.response)) {
        response.response = response.response.replace(
          unconfirmedClaim,
          'solicitud pendiente de confirmación',
        );
        reviewedProposal.rejections.push('UNCONFIRMED_ACTION_CLAIM');
      }
      if (
        reviewedProposal.action.type === 'none' &&
        this.containsUnbackedFollowupPromise(response.response)
      ) {
        const kept = response.response
          .split(/(?<=[.!?])\s+/u)
          .filter(
            (sentence) => !this.containsUnbackedFollowupPromise(sentence),
          );
        response.response =
          kept.join(' ').trim() ||
          'Puedo ayudarle con la información disponible por este chat.';
        reviewedProposal.rejections.push('UNBACKED_FOLLOWUP_PROMISE');
      }
    }
    const acceptedProfile = response.diagnostic
      ? context.commercialProfile
      : { ...context.commercialProfile, ...response.commercialProfile };
    response.commercialProfile = {
      ...acceptedProfile,
      ...((commercialSnapshot.marketInferenceSource
        ? commercialSnapshot.marketInferenceSource === 'EXPLICIT_PROJECT' ||
          commercialSnapshot.marketInferenceSource ===
            'EXPLICIT_CUSTOMER_MARKET'
        : commercialSnapshot.marketSource === 'CURRENT') &&
      commercialSnapshot.market
        ? { market: commercialSnapshot.market }
        : {}),
      pendingQuestions: policy.pendingQuestions,
    };
    if (!isNous) {
      Object.assign(
        response,
        this.commercialPolicy.enforceResponsePolicy(response, policy),
      );
    }
    // This commercial repair applies after either engine, including provider
    // output that ignored an otherwise safe learning item.
    const policyReview = this.commercialPolicy.repairCommercialClaims(
      response.response,
      approvedKnowledge,
      commercialSnapshot.offers.some((offer) => offer.promotion),
    );
    response.response = policyReview.response;
    reviewedProposal?.rejections.push(...policyReview.reasons);
    const commercialReview = reviewCommercialClaims(
      response.response,
      commercialSnapshot,
    );
    response.response = answerExplicitPriceIfMissing(
      commercialReview.response,
      commercialSnapshot,
      policy.guidance.priceAnswerRequired,
    );
    if (
      !policy.guidance.priceAnswerRequired &&
      !commercialSnapshot.renewalRequested &&
      monetaryValuesIn(response.response).length > 0
    ) {
      const recommended = commercialSnapshot.offers.find(
        (offer) => offer.id === commercialSnapshot.recommendedOfferId,
      );
      response.response = recommended
        ? `${recommended.name} puede encajar con lo que necesita. ${commercialSnapshot.additionalScope?.length ? `La parte de ${commercialSnapshot.additionalScope.join(' y ')} requiere valoración aparte.` : ''}`.trim()
        : 'Puedo orientarle sobre la opción que mejor cubra su necesidad. ¿Qué función es la más importante para usted?';
      reviewedProposal?.rejections.push('UNREQUESTED_PRICE');
    }
    const recommended = commercialSnapshot.offers.find(
      (offer) => offer.id === commercialSnapshot.recommendedOfferId,
    );
    if (
      policy.guidance.priceAnswerRequired &&
      commercialSnapshot.additionalScope?.length &&
      !/\b(?:valoraci[oó]n|cotizaci[oó]n|estimar)\b/iu.test(response.response)
    ) {
      response.response =
        `${response.response} ${commercialSnapshot.additionalScope.join(' y ')} requiere valoración aparte; no hay precio confirmado para ese adicional.`.trim();
    }
    if (
      !response.diagnostic &&
      policy.guidance.allowPlanRecommendation &&
      recommended &&
      !(
        recommended.promotion &&
        recommended.policyVersion === BLACK_FRIDAY_LANDING_POLICY_VERSION
      ) &&
      !response.response
        .toLocaleLowerCase('es')
        .includes(recommended.name.toLocaleLowerCase('es'))
    ) {
      const pertinentScope = recommended.scope
        .split(';')[0]
        .trim()
        .replace(/\.$/u, '');
      const recommendation =
        pertinentScope && pertinentScope.length <= 180
          ? `${recommended.name}: ${pertinentScope}.`
          : `Le recomiendo ${recommended.name}.`;
      const additional = commercialSnapshot.additionalScope?.length
        ? ` ${commercialSnapshot.additionalScope.join(' y ')} requiere valoración por separado.`
        : '';
      response.response =
        /\b(?:todo|proyecto completo)\b.{0,80}\b(?:personalizado|a medida|valoraci[oó]n)\b|\b(?:valor|precio)\b.{0,80}\b(?:depende|confirmar|valoraci[oó]n)\b/iu.test(
          response.response,
        )
          ? `${recommendation}${additional}`
          : `${recommendation}${additional} ${response.response}`.trim();
    }
    if (
      commercialSnapshot.renewalRequested &&
      recommended?.renewalUsdPerYear &&
      !new RegExp(`\\b${recommended.renewalUsdPerYear}\\b`).test(
        response.response,
      )
    ) {
      const terms = `El primer año de dominio y hosting está incluido según el alcance de ${recommended.name}. Desde el segundo año, la renovación conjunta de dominio y hosting cuesta USD ${recommended.renewalUsdPerYear} anuales.`;
      response.response =
        policy.guidance.currentTopic === 'renewal' ||
        policy.guidance.currentTopic === 'infrastructure'
          ? terms
          : `${response.response} ${terms}`.trim();
    }
    if (policy.pendingQuestions.includes('timeline')) {
      const customScope = [
        customerMessage,
        context.commercialProfile?.service,
        context.commercialProfile?.need,
      ]
        .filter(Boolean)
        .join(' ')
        .toLocaleLowerCase('es')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '');
      const days =
        recommended?.estimatedBusinessDays ??
        (commercialSnapshot.policies?.length &&
        /\b(?:software a medida|aplicacion movil|app movil|aplicacion web|web app|moodle)\b/.test(
          customScope,
        )
          ? 30
          : undefined);
      const clauses = commercialClauses(response.response);
      const kept = clauses.filter((sentence) => {
        const quantities = deliveryQuantitiesIn(sentence);
        return (
          !quantities.length ||
          (Boolean(days) &&
            quantities.every(
              (match) =>
                Number(match[1]) === days && /^d[ií]a/iu.test(match[2]),
            ) &&
            /\b(?:estimad[oa]|aproximad[oa]|alrededor|sujeto|depende)\b/iu.test(
              sentence,
            ))
        );
      });
      response.response = joinReviewedClauses(response.response, clauses, kept);
      if (
        days &&
        !new RegExp(`\\b${days}\\s+d[ií]as`).test(response.response)
      ) {
        const terms = `El plazo estimado${commercialSnapshot.additionalScope?.length ? ' del plan base' : ''} es de aproximadamente ${days} días laborables, sujeto a que entregue a tiempo textos, imágenes, accesos y demás material necesario; si se retrasa la entrega, el plazo se desplaza.`;
        response.response = `${response.response} ${terms}`.trim();
      }
    }
    // Recheck after commercial substitutions, then repair any still-required price.
    const finalCommercialReview = reviewCommercialClaims(
      response.response,
      commercialSnapshot,
    );
    response.response = answerExplicitPriceIfMissing(
      finalCommercialReview.response,
      commercialSnapshot,
      policy.guidance.priceAnswerRequired,
    );
    response.response = answerExplicitPriceIfMissing(
      response.response,
      commercialSnapshot,
      policy.guidance.priceAnswerRequired,
    );
    if (
      (initialCampaignInquiry || priorityCampaignInquiry) &&
      !response.diagnostic
    ) {
      const campaignOffers = commercialSnapshot.offers.filter(
        (offer) =>
          offer.promotion &&
          offer.policyVersion === BLACK_FRIDAY_LANDING_POLICY_VERSION &&
          offer.priceType !== 'QUOTE_REQUIRED' &&
          Boolean(offer.amount),
      );
      const campaignOffer = campaignOffers[0];
      const dualCurrencyCampaign =
        campaignOffers.length === 2 &&
        campaignOffers.some(
          (offer) => offer.currency === 'EUR' && offer.market === 'ES',
        ) &&
        campaignOffers.some(
          (offer) => offer.currency === 'USD' && offer.market === 'EC',
        );
      const scopeItems =
        campaignOffer?.scope
          .split(';')
          .map((item) => item.trim().replace(/[.;\s]+$/u, ''))
          .filter(Boolean) ?? [];
      const repeatedScopeItems = scopeItems.filter((item) =>
        response.response
          .toLocaleLowerCase('es')
          .includes(item.toLocaleLowerCase('es')),
      ).length;
      const usefulAnswer =
        /black friday/iu.test(response.response) &&
        hasAuthorizedMonetaryValue(response.response, commercialSnapshot) &&
        /\b(?:landing|p[aá]gina)\b/iu.test(response.response) &&
        /\b(?:captar|captaci[oó]n|prospectos?|contacto|formulario|whatsapp|presentar)\b/iu.test(
          response.response,
        ) &&
        /¿[^?]+\?/u.test(response.response) &&
        !/¿(?:en qu[eé]|qu[eé] servicio)\b[^?]*\?/iu.test(response.response) &&
        repeatedScopeItems < 4;
      if (campaignOffer && !usefulAnswer && !dualCurrencyCampaign) {
        const name = /black friday/iu.test(campaignOffer.name)
          ? campaignOffer.name
          : `Black Friday ${campaignOffer.name}`;
        const benefit = scopeItems.some((item) => /whatsapp/iu.test(item))
          ? ' y facilitar consultas por WhatsApp'
          : scopeItems.some((item) =>
                /captaci[oó]n|leads|prospectos/iu.test(item),
              )
            ? ' y captar prospectos'
            : '';
        const amount =
          campaignOffer.currency === 'EUR'
            ? `€${campaignOffer.amount}`
            : `USD $${campaignOffer.amount}`;
        const concreteRequest =
          /\b(?:tienda|vender|cobrar|reservas?|pagos?|planes?|página web|sitio web|necesito)\b/iu.test(
            customerMessage,
          );
        const introduction = `La promoción ${name} cuesta ${amount}. Es una página de una sola sección para presentar su negocio${benefit}.`;
        response.response = concreteRequest
          ? `${introduction} ${response.response}`.trim()
          : `Hola. ${introduction} ¿A qué se dedica su negocio?`;
        const reviewed = reviewCommercialClaims(
          response.response,
          commercialSnapshot,
        );
        response.response = reviewed.response;
        reviewedProposal?.rejections.push(
          'CAMPAIGN_GENERIC_REPLY_REPAIRED',
          ...reviewed.reasons,
        );
      }
    }
    if (
      policy.pendingQuestions.includes('timeline') &&
      this.commercialPolicy.remainingPendingQuestions(
        ['timeline'],
        response.response,
      ).length &&
      !/\b(?:plazo|tiempo de entrega)\b[^.!?]*\b(?:valoraci[oó]n|confirmarse|confirmaci[oó]n)\b/iu.test(
        response.response,
      )
    ) {
      response.response = `${response.response} El plazo requiere valoración del alcance antes de confirmar una fecha.`;
    }
    if (!response.diagnostic) {
      response.response = continueUnpricedCampaign({
        response: response.response,
        customerMessage,
        snapshot: commercialSnapshot,
        profile: response.commercialProfile,
        priceRequested: policy.guidance.priceAnswerRequired,
        allowDiscoveryQuestion: policy.guidance.allowDiscoveryQuestion,
      });
    }
    const replyBeforeGreeting = response.response;
    const currentTurnContents = (turnMessages?.length
      ? turnMessages.map((message) => message.content || '')
      : [inbound.content || '']).map(redactPaymentMessageForAi);
    const greetingInput = {
      customerMessage: currentTurnContents.at(-1) || '',
      contactName: conversation.contact.name || '',
      firstReply,
      greetNormally: !response.diagnostic,
      safetyMessage: `${currentTurnContents.join('\n')}\n${replyBeforeGreeting}`,
      customerHistory: context.recentMessages
        .filter((message) => message.role === 'user')
        .map((message) => message.content).concat(currentTurnContents.slice(0, -1)),
    };
    response.response = this.polishInitialGreeting({
      reply: response.response,
      ...greetingInput,
    });
    reviewedProposal?.rejections.push(...commercialReview.reasons);
    reviewedProposal?.rejections.push(...finalCommercialReview.reasons);

    const outputDecision = this.conversationGuard.inspectGeneratedResponse(
      response.response,
    );
    if (outputDecision.action === 'BLOCK') {
      this.logger.error(
        `Respuesta del motor ${engineResult.engine} bloqueada por ${outputDecision.reason} en conversación ${data.conversationId}`,
      );
      response.response =
        'Disculpe, no pude procesar la respuesta de forma segura. ¿Podría reformular su solicitud?';
      response.detectedIntent = 'error';
      response.nextAction = 'sin_accion';
      response.commercialProfile = context.commercialProfile
        ? { ...context.commercialProfile }
        : undefined;
      response.diagnostic = {
        category: 'OUTPUT_BLOCKED',
        code: `HERMES_OUTPUT_${outputDecision.reason}`,
        summary: `Respuesta bloqueada por ${outputDecision.reason}`,
        attempts: 1,
        recovered: true,
        requiresHumanReview: false,
      };
    }

    if (
      !response.diagnostic &&
      this.containsUnbackedFollowupPromise(response.response)
    ) {
      response.diagnostic = {
        category: 'CONTEXT_ERROR',
        code: 'HERMES_UNBACKED_FOLLOWUP_PROMISE',
        summary: 'La respuesta prometía seguimiento sin una acción registrada',
        attempts: 1,
        recovered: true,
        requiresHumanReview: true,
      };
    }

    if (response.diagnostic?.category === 'POLICY_VIOLATION') {
      response.detectedIntent =
        policy.intent === 'consulta_precio'
          ? 'consulta_precio'
          : 'info_general';
      response.nextAction = 'sin_accion';
      response.suggestedTags = undefined;
    }

    let incident: HermesIncidentMetadata | undefined;
    if (response.diagnostic) {
      let reviewTaskId: string | undefined;
      if (response.diagnostic.requiresHumanReview) {
        try {
          const reviewTask = await this.tasks.requestHermesReview({
            conversationId: data.conversationId,
            contactId: data.contactId,
            leadId: context.leadId,
            sourceMessageId: inbound.id,
            category: response.diagnostic.category,
            code: response.diagnostic.code,
            summary: response.diagnostic.summary,
          });
          reviewTaskId = reviewTask.id;
          response.response = [
            'PROVIDER_ERROR',
            'INVALID_PROVIDER_RESPONSE',
          ].includes(response.diagnostic.category)
            ? 'Disculpe, no pude completar la respuesta en este momento. Ya dejé registrado el caso para revisarlo y continuar por este mismo chat.'
            : 'Permítame consultar este punto con el equipo. Le confirmaremos por este mismo chat.';
        } catch {
          this.logger.error(
            JSON.stringify({
              event: 'hermes_review_task_failed',
              category: 'TASK_PERSISTENCE_ERROR',
            }),
          );
          response.response =
            'Disculpe, no pude completar la respuesta en este momento. ¿Podría enviar nuevamente su mensaje para intentarlo otra vez?';
        }
      }
      incident = toIncidentMetadata(
        {
          ...response.diagnostic,
          requiresHumanReview: Boolean(reviewTaskId),
        },
        inbound.id,
        reviewTaskId,
      );
    }

    // Mientras Gemini redactaba, un mensaje nuevo o un handoff puede haber
    // cambiado quién debe responder. Nunca enviar una respuesta desactualizada.
    const currentConversation = await this.prisma.conversation.findUnique({
      where: { id: data.conversationId },
      select: { status: true },
    });
    if (
      !currentConversation ||
      currentConversation.status !== ConversationStatus.ACTIVE
    ) {
      this.logSkip(data, 'CONVERSATION_CHANGED_DURING_GENERATION', {
        status: currentConversation?.status ?? 'NOT_FOUND',
      });
      await recordSuppressedInference('CONVERSATION_CHANGED_DURING_GENERATION');
      return;
    }
    if (await this.hasNewerInbound(data.conversationId, inbound)) {
      this.logSkip(data, 'NEWER_INBOUND_DURING_GENERATION');
      await recordSuppressedInference('NEWER_INBOUND_DURING_GENERATION');
      return;
    }

    let quoteCreated = false;
    const requestedPriceWithoutAuthorizedValue =
      policy.pendingQuestions.includes('price') &&
      !hasAuthorizedMonetaryValue(response.response, commercialSnapshot);
    const requestedTimelineWithoutAuthorizedValue =
      policy.pendingQuestions.includes('timeline') &&
      deliveryQuantitiesIn(response.response).length === 0;
    if (
      !response.diagnostic &&
      !isNous &&
      (requestedPriceWithoutAuthorizedValue ||
        requestedTimelineWithoutAuthorizedValue) &&
      this.hasEnoughScopeForQuote(response.commercialProfile)
    ) {
      const quote = await this.tasks.requestQuote({
        conversationId: data.conversationId,
        contactId: data.contactId,
        leadId: context.leadId,
        sourceMessageId: inbound.id,
        scopeSummary: [
          response.commercialProfile?.service,
          response.commercialProfile?.need,
          response.commercialProfile?.sector,
          response.commercialProfile?.users,
          response.commercialProfile?.timeline,
        ]
          .filter(Boolean)
          .join('; '),
      });
      quoteCreated = true;
      response.response = `${response.response} He registrado una solicitud de cotización para que el equipo prepare la valoración de ${requestedPriceWithoutAuthorizedValue && requestedTimelineWithoutAuthorizedValue ? 'precio y plazo' : requestedPriceWithoutAuthorizedValue ? 'precio' : 'plazo'}; queda pendiente de revisión.`;
      response.detectedIntent = 'cotizacion';
      response.nextAction = 'solicitar_cotizacion_humana';
      response.commercialProfile = {
        ...response.commercialProfile,
        nextStep: `Cotización ${quote.id} pendiente de revisión`,
      };
    }

    const shouldHandoff =
      !response.diagnostic &&
      (isNous
        ? reviewedProposal?.action.type === 'request_handoff'
        : this.checkHandoffSignals(customerMessage, response.detectedIntent));
    let actionResult: string = 'MESSAGE_ONLY';
    if (
      isNous &&
      !response.diagnostic &&
      reviewedProposal?.action.type === 'request_callback'
    ) {
      const callback = await this.tasks.requestCallback({
        conversationId: data.conversationId,
        contactId: data.contactId,
        leadId: context.leadId,
        sourceMessageId: inbound.id,
        requestedAt: policy.requestedCallAt,
      });
      actionResult = `CALLBACK_TASK_PENDING:${callback.id}`;
      response.nextAction = 'solicitar_confirmacion_reunion';
    }
    if (
      isNous &&
      !response.diagnostic &&
      reviewedProposal?.action.type === 'propose_quote_task'
    ) {
      const quote = await this.tasks.requestQuote({
        conversationId: data.conversationId,
        contactId: data.contactId,
        leadId: context.leadId,
        sourceMessageId: inbound.id,
        scopeSummary: [
          context.commercialProfile?.service,
          context.commercialProfile?.need,
          customerMessage,
        ]
          .filter(Boolean)
          .join('; ')
          .slice(0, 500),
      });
      actionResult = `QUOTE_TASK_PENDING:${quote.id}`;
      quoteCreated = true;
      response.detectedIntent = 'cotizacion';
      response.nextAction = 'solicitar_cotizacion_humana';
      if (
        /^(?:s[ií]|claro|de acuerdo|por favor)[.!]?$/iu.test(
          customerMessage.trim(),
        )
      )
        response.response =
          'He registrado su solicitud de cotización con los requisitos que ya nos indicó. Está pendiente de revisión por el equipo comercial.';
    }
    if (shouldHandoff) {
      this.logger.log(
        JSON.stringify({
          event: 'handoff_requested',
          conversationId: data.conversationId,
          sourceMessageId: inbound.id,
        }),
      );
      await this.handoffs.create(
        {
          conversationId: data.conversationId,
          reason: this.handoffReason(response.detectedIntent),
          reasonDetail: 'Handoff automático solicitado en la conversación.',
        },
        undefined,
        response.detectedIntent === 'solicitud_humano'
          ? { sourceMessageId: inbound.id }
          : undefined,
      );
      actionResult = 'HUMAN_HANDOFF_CREATED';
      if (isNous) {
        response.detectedIntent = 'solicitud_humano';
        response.nextAction = 'derivar_humano';
      }
    }
    if (
      !(await this.hasConversationStatus(
        data.conversationId,
        shouldHandoff
          ? [ConversationStatus.ACTIVE, ConversationStatus.HANDED_OFF]
          : [ConversationStatus.ACTIVE],
      ))
    ) {
      this.logSkip(data, 'CONVERSATION_STATUS_REJECTED_BEFORE_SEND');
      await recordSuppressedInference(
        'CONVERSATION_STATUS_REJECTED_BEFORE_SEND',
      );
      return;
    }
    const campaignOffers = commercialSnapshot.offers.filter(
      (offer) =>
        offer.promotion &&
        offer.policyVersion === BLACK_FRIDAY_LANDING_POLICY_VERSION,
    );
    // One selected, priced CRM offer is required for a single-currency pitch.
    const campaignOffer =
      campaignOffers.length === 1 &&
      campaignOffers[0].priceType !== 'QUOTE_REQUIRED' &&
      campaignOffers[0].amount &&
      !commercialSnapshot.needsMarketClarification &&
      !commercialSnapshot.needsCampaignTariffConfirmation &&
      !commercialSnapshot.needsAdMarketConflictClarification
        ? campaignOffers[0]
        : undefined;
    const detailParts =
      !response.diagnostic &&
      !shouldHandoff &&
      !quoteCreated &&
      campaignOffer &&
      blackFridayIdentified &&
      (generalCampaignInquiry ||
        asksForBlackFridayDetails(customerMessage) ||
        (initialCampaignInquiry && Boolean(verifiedAdCampaign)))
        ? blackFridayDetailParts({
            offer: campaignOffer,
            profile: response.commercialProfile,
            recentMessages: context.recentMessages,
            customerMessage,
            maxParts: Math.min(9, engineResult.f3CapsBudget?.maxParts ?? 9),
            salutation: resolveCustomerSalutation(
              greetingInput.contactName,
              explicitSalutationPreference([
                ...greetingInput.customerHistory,
                greetingInput.customerMessage,
              ]),
            ),
            firstReply: greetingInput.firstReply,
            timeZone: blackFridayGreetingTimeZone(campaignOffer),
          })
        : undefined;
    const packageParts =
      !ambiguousPromotionInquiry &&
      !detailParts &&
      !response.diagnostic &&
      !shouldHandoff &&
      !quoteCreated
        ? commercialPackageParts({
            message: customerMessage,
            snapshot: commercialSnapshot,
            priceRequested: policy.guidance.priceAnswerRequired,
            maxParts: Math.min(9, engineResult.f3CapsBudget?.maxParts ?? 9),
          })
        : undefined;
    if (packageParts && priorityCampaignInquiry && campaignOffer) {
      const amount =
        campaignOffer.currency === 'EUR'
          ? `EUR €${campaignOffer.amount}`
          : `USD $${campaignOffer.amount}`;
      const intro = this.polishInitialGreeting({
        reply: `La promoción ${campaignOffer.name} está disponible por ${amount} para una landing de una sección. Si necesita más alcance, estas son las opciones:`,
        ...greetingInput,
      });
      packageParts[0] = `${intro}\n\n${packageParts[0]}`;
    }
    const specificAnswer =
      !detailParts &&
      !response.diagnostic &&
      !shouldHandoff &&
      !policy.guidance.priceAnswerRequired &&
      blackFridayIdentified &&
      campaignOffer
        ? blackFridaySpecificAnswer(customerMessage, campaignOffer)
        : undefined;
    if (packageParts) {
      response.response = packageParts.join('\n\n');
      reviewedProposal?.rejections.push('PACKAGE_CARDS_FROM_PRICE_LIST');
    } else if (detailParts) {
      response.response = detailParts.join(' ');
      reviewedProposal?.rejections.push(
        'CAMPAIGN_SCOPE_COMPLETED_FROM_PRICE_LIST',
      );
    } else if (specificAnswer) {
      response.response = specificAnswer;
      reviewedProposal?.rejections.push(
        'CAMPAIGN_SPECIFIC_ANSWER_FROM_PRICE_LIST',
      );
    }
    response.response = response.response
      .replace(/\bComprendido[.,;:]?\s*/giu, '')
      .replace(
        /\bEntendido\. Para dimensionar mejor su proyecto[,:]?\s*/giu,
        '',
      );
    if (
      ambiguousPromotionInquiry &&
      !response.diagnostic &&
      !shouldHandoff &&
      !quoteCreated
    )
      response.response = budgetWithCampaignReference
        ? 'Con gusto. ¿Se refiere a su presupuesto o a una promoción específica?'
        : 'Con gusto. ¿A qué promoción u oferta se refiere?';
    response.detectedIntent = reconcileCommercialIntent(
      response.detectedIntent,
      response.response,
      policy.guidance.priceAnswerRequired,
      quoteCreated,
    );
    response.commercialProfile = {
      ...response.commercialProfile,
      pendingQuestions: policy.pendingQuestions,
    };
    this.logger.log(
      JSON.stringify({
        event: 'commercial_response_finalized',
        correlationId: inbound.id,
        conversationId: data.conversationId,
        engine: engineResult.engine,
        currentTopic: policy.guidance.currentTopic,
        preliminaryIntent: policy.intent,
        finalIntent: response.detectedIntent,
        priceAnswerRequired: policy.guidance.priceAnswerRequired,
        allowPriceAnswer: policy.guidance.allowPriceAnswer,
        recommendedOfferId: commercialSnapshot.recommendedOfferId,
        ...(verifiedAdCampaign && activeCampaignOffer
          ? {
              advertisingPolicyVersion: verifiedAdCampaign.policyVersion,
              advertisingMappingSource: verifiedAdCampaign.source,
            }
          : {}),
        fallback: response.diagnostic?.code,
        claimRemoved:
          policyReview.reasons.length > 0 ||
          commercialReview.reasons.length > 0 ||
          finalCommercialReview.reasons.length > 0 ||
          Boolean(reviewedProposal?.rejections.length),
        quoteCreated,
      }),
    );
    const greetedParts =
      isNous &&
      engineResult.replyParts?.length &&
      replyBeforeGreeting === engineResult.replyText &&
      !response.diagnostic
        ? [
            this.polishInitialGreeting({
              reply: engineResult.replyParts[0],
              ...greetingInput,
            }),
            ...engineResult.replyParts.slice(1),
          ]
        : undefined;
    const conversationalParts =
      packageParts ??
      detailParts ??
      (isNous &&
      !(
        activeCampaignOffer &&
        (initialCampaignInquiry ||
          priorityCampaignInquiry ||
          generalCampaignInquiry)
      ) &&
      !response.diagnostic &&
      greetedParts?.length &&
      response.response ===
        this.polishInitialGreeting({ reply: replyBeforeGreeting, ...greetingInput })
        ? greetedParts
        : [response.response]);
    // Detail parts already passed the 1000-character bound and carry approved
    // paragraph breaks. The generic splitter collapses consecutive newlines.
    const greetingOnlyChange =
      !packageParts && !detailParts && conversationalParts.length === 1 &&
      response.response === this.polishInitialGreeting({ reply: replyBeforeGreeting, ...greetingInput });
    const originalParts = greetingOnlyChange
      ? splitWhatsAppMessage(replyBeforeGreeting, this.positiveInteger('AI_MESSAGE_SPLIT_THRESHOLD', 520))
      : undefined;
    const firstGreetedPart = originalParts?.length
      ? this.polishInitialGreeting({ reply: originalParts[0], ...greetingInput })
      : undefined;
    let messageParts =
      detailParts ??
      (originalParts && originalParts.length > 1 && firstGreetedPart &&
      [firstGreetedPart, ...originalParts.slice(1)].join(' ') === response.response.replace(/\s+/gu, ' ').trim()
        ? [
            ...splitWhatsAppMessage(
              firstGreetedPart,
              1000,
            ),
            ...originalParts.slice(1),
          ]
        : undefined) ??
      conversationalParts.flatMap((part) =>
        splitWhatsAppMessage(
          part,
          packageParts
            ? 1000
            : this.positiveInteger('AI_MESSAGE_SPLIT_THRESHOLD', 520),
        ),
      );
    // Some deterministic commercial branches replace the earlier polished
    // response. Apply the same greeting to the actual first delivered part.
    if (!response.diagnostic && !shouldHandoff && messageParts.length) {
      const first = this.polishInitialGreeting({
        reply: messageParts[0],
        ...greetingInput,
        safetyMessage: `${greetingInput.safetyMessage}\n${messageParts.join('\n')}`,
      });
      if (first !== messageParts[0]) {
        messageParts = [
          ...(first.length <= 1000 ? [first] : splitWhatsAppMessage(first, 1000)),
          ...messageParts.slice(1),
        ];
      }
    }
    // A greeting can push an otherwise affordable reply over the preferred
    // threshold. Repack only that case, without changing the F3 reservation
    // or the physical WhatsApp limit. Keep the normal suppression on failure.
    if (
      engineResult.f3CapsBudget &&
      originalParts &&
      originalParts.length <= engineResult.f3CapsBudget.maxParts &&
      messageParts.length > engineResult.f3CapsBudget.maxParts &&
      messageParts.join(' ').replace(/\s+/gu, ' ').trim() ===
        response.response.replace(/\s+/gu, ' ').trim()
    ) {
      try {
        const repacked = splitWhatsAppMessage(response.response, 1000);
        if (
          repacked.length <= engineResult.f3CapsBudget.maxParts &&
          repacked.length <= 9 &&
          repacked.every((part) => part.length <= 1000) &&
          repacked.join(' ') === response.response.replace(/\s+/gu, ' ').trim()
        ) {
          messageParts = repacked;
        }
      } catch {
        // The existing cost-cap suppression below remains authoritative.
      }
    }
    if (
      engineResult.f3CapsBudget &&
      (messageParts.length > engineResult.f3CapsBudget.maxParts ||
        Date.parse(engineResult.f3CapsBudget.validUntil) <= Date.now() ||
        Date.parse(engineResult.f3CapsBudget.serviceWindowExpiresAt) <=
          Date.now())
    ) {
      this.logSkip(data, 'COST_CAP_NOT_ENFORCEABLE');
      await recordSuppressedInference('COST_CAP_NOT_ENFORCEABLE');
      return;
    }
    if (messageParts.length > 9) {
      this.logSkip(data, 'TOO_MANY_REPLY_PARTS');
      await recordSuppressedInference('TOO_MANY_REPLY_PARTS');
      return;
    }
    if (
      !response.diagnostic &&
      messageParts.some(
        (part) =>
          !part.trim() ||
          this.conversationGuard.inspectGeneratedResponse(part).action ===
            'BLOCK',
      )
    ) {
      this.logSkip(data, 'REPLY_PART_BLOCKED');
      await recordSuppressedInference('REPLY_PART_BLOCKED');
      return;
    }
    const modality = this.config.get<string>('HERMES_REPLY_MODALITY', 'mirror');
    const wantsVoice = Boolean(
      data.inboundTurnId &&
      !engineResult.f3CapsBudget &&
      this.voice &&
      (modality === 'voice' ||
        (modality === 'mirror' &&
          turnMessages?.at(-1)?.type === MessageType.AUDIO)),
    );
    let voiceMediaIds: string[] = [];
    if (wantsVoice && messageParts.length <= 3) {
      let generated: Buffer[] | null = null;
      try {
        const synthesized: Buffer[] = [];
        for (const content of messageParts)
          synthesized.push(await this.voice!.synthesize(content));
        generated = synthesized;
      } catch (error) {
        voiceMediaIds = [];
        const reasonCode =
          error instanceof VoiceProcessingError
            ? error.code
            : 'AUDIO_SYNTHESIS_FAILED';
        this.logger.warn(
          JSON.stringify({
            event:
              reasonCode === 'AUDIO_TOOL_UNAVAILABLE' ||
              reasonCode === 'AUDIO_CONVERSION_FAILED' ||
              reasonCode === 'TTS_INVALID_OGG'
                ? 'audio_conversion_failed'
                : 'voice_synthesis_failed',
            reasonCode,
          }),
        );
      }
      if (generated) {
        try {
          for (const bytes of generated)
            voiceMediaIds.push(await this.meta.uploadVoiceNote(bytes));
        } catch (error) {
          voiceMediaIds = [];
          const reasonCode =
            error instanceof MetaMediaUploadError
              ? error.reasonCode
              : 'VOICE_MEDIA_UPLOAD_FAILED';
          this.logger.warn(
            JSON.stringify({
              event: 'voice_media_upload_failed',
              reasonCode,
            }),
          );
        }
      }
    }
    const resolutionProofs = this.commercialResolutionSpans(
      messageParts,
      policy.pendingQuestions,
      commercialSnapshot,
    );
    await this.deliveries.prepareBatch(
      {
        deliveryKind: 'HERMES_REPLY',
        conversationId: data.conversationId,
        contactId: data.contactId,
        sourceMessageId: inbound.id,
        sender: 'HERMES',
        allowHandedOff: shouldHandoff,
        parts: messageParts.map((content, partIndex) => ({
          partIndex,
          content,
          ...(data.inboundTurnId
            ? {
                metadata: {
                  conversationTurnId: data.inboundTurnId,
                  ...(voiceMediaIds[partIndex]
                    ? { voiceMediaId: voiceMediaIds[partIndex] }
                    : {}),
                  ...(engineResult.f3CapsBudget
                    ? { f3CapsBudget: engineResult.f3CapsBudget }
                    : {}),
                  ...(engineResult.f3CallTrace
                    ? {
                        f3CallTrace: {
                          ...engineResult.f3CallTrace,
                          metaPartsPlanned: messageParts.length,
                        },
                      }
                    : {}),
                },
              }
            : {}),
          ...(partIndex === 0
            ? {
                metadata: {
                  commercialResolution: {
                    version: 2,
                    sourceMessageId: inbound.id,
                    pendingQuestions: policy.pendingQuestions,
                    resolvedByOperation: quoteCreated
                      ? policy.pendingQuestions.filter(
                          (question) =>
                            question === 'price' || question === 'timeline',
                        )
                      : [],
                    resolvedByPart: messageParts.map((_, index) => [
                      ...new Set(
                        resolutionProofs
                          .filter(
                            (proof) =>
                              proof.partIndexes.length === 1 &&
                              proof.partIndexes[0] === index,
                          )
                          .flatMap((proof) => proof.questions),
                      ),
                    ]),
                    resolvedBySpan: resolutionProofs.filter(
                      (proof) => proof.partIndexes.length > 1,
                    ),
                  },
                  conversationEngine: engineResult.engine,
                  ...(data.inboundTurnId
                    ? {
                        conversationTurnId: data.inboundTurnId,
                        ...(voiceMediaIds[partIndex]
                          ? { voiceMediaId: voiceMediaIds[partIndex] }
                          : {}),
                      }
                    : {}),
                  providerModel: engineResult.providerModel,
                  ...(engineResult.f3CapsBudget
                    ? { f3CapsBudget: engineResult.f3CapsBudget }
                    : {}),
                  ...(engineResult.f3CallTrace
                    ? {
                        f3CallTrace: {
                          ...engineResult.f3CallTrace,
                          metaPartsPlanned: messageParts.length,
                        },
                      }
                    : {}),
                  ...(engineResult.promptVersion
                    ? { promptVersion: engineResult.promptVersion }
                    : {}),
                  traceId: engineResult.traceId,
                  ...(engineResult.learningExposed?.length
                    ? { learningExposed: engineResult.learningExposed }
                    : {}),
                  tokensUsed: response.tokensUsed,
                  latencyMs: Date.now() - startedAt,
                  ...(isNous
                    ? {
                        proposalUnchanged:
                          engineResult.replyText === response.response,
                        proposedReplySha256: createHash('sha256')
                          .update(engineResult.replyText)
                          .digest('hex'),
                        proposalRejections: reviewedProposal?.rejections,
                        proposedAction:
                          engineResult.proposedActions[0]?.type ?? 'none',
                        actionResult,
                      }
                    : {}),
                  costEstimate: response.costEstimate,
                  ...(incident ? { hermesIncident: incident } : {}),
                },
              }
            : {}),
        })),
      },
      ...(deliveryClaim ? ([deliveryClaim] as const) : ([] as const)),
    );
    if (data.inboundTurnId) {
      const configured = Number(
        this.config.get('HERMES_CONVERSATION_MESSAGE_DELAY_MS'),
      );
      const delayMs =
        Number.isSafeInteger(configured) && configured >= 0 ? configured : 3000;
      if (delayMs > 0) await delay(delayMs);
    }
    let delivery: Awaited<
      ReturnType<AutomatedDeliveryService['deliverPreparedBatch']>
    >;
    let persistedLead: Awaited<
      ReturnType<LeadsService['recordCommercialProfileFromConversation']>
    >;
    try {
      delivery = await this.deliveries.deliverPreparedBatch(inbound.id);
    } finally {
      // Also reconcile a confirmed first part when a later dispatch throws.
      persistedLead = await this.reconcileDeliveryProfile(
        data,
        inbound.id,
        inbound,
        response.commercialProfile,
      );
    }
    const sentParts = delivery.confirmed;
    if (delivery.reasonCode === 'NOUS_PILOT_STOPPED') {
      await this.requestStoppedNousReview(data, inbound.id, sentParts);
      this.logSkip(data, 'NOUS_PILOT_STOPPED');
      return;
    }
    if (engineResult.f3CallTrace) {
      this.logger.log(
        JSON.stringify({
          event: 'f3_canary_call_outcome',
          ...engineResult.f3CallTrace,
          metaPartsPlanned: messageParts.length,
          metaPartsConfirmed: sentParts,
          deliveryReasonCode: delivery.reasonCode ?? null,
        }),
      );
    }
    if (sentParts === 0) {
      this.logSkip(data, delivery.reasonCode || 'DELIVERY_NOT_CONFIRMED');
      return;
    }
    if (await this.hasNewerInbound(data.conversationId, inbound)) {
      this.logSkip(data, 'NEWER_INBOUND_AFTER_DELIVERY');
      return;
    }
    if (incident) {
      await this.persistHermesIncident(data.conversationId, incident);
      if (incident.requiresHumanReview && this.learningReviews) {
        try {
          await this.learningReviews.scheduleIncident({
            conversationId: data.conversationId,
            sourceMessageId: inbound.id,
            code: incident.code,
          });
        } catch (error) {
          this.logger.warn(
            `No se pudo programar revisión de incidente: ${error instanceof Error ? error.name : 'UNKNOWN'}`,
          );
        }
      }
    }
    const latencyMs = Date.now() - startedAt;
    await this.prisma.conversation.update({
      where: { id: data.conversationId },
      data: { updatedAt: new Date() },
    });

    if (response.suggestedTags || response.detectedIntent) {
      if (await this.hasNewerInbound(data.conversationId, inbound)) return;
      await this.persistConversationState(data.conversationId, response);
    }

    if (
      !response.diagnostic &&
      this.shouldQualifyLead(response.detectedIntent)
    ) {
      if (await this.hasNewerInbound(data.conversationId, inbound)) return;
      await this.leads.qualifyFromConversation({
        contactId: data.contactId,
        conversationId: data.conversationId,
        detectedIntent: response.detectedIntent,
        productOfInterest: context.productOfInterest,
        commercialProfile:
          this.commercialProfileFromMetadata(persistedLead?.metadata) ??
          response.commercialProfile ??
          context.commercialProfile,
      });
    }

    this.logger.log(
      JSON.stringify({
        event: 'auto_reply_sent',
        conversationId: data.conversationId,
        correlationId: inbound.id,
        conversationEngine: engineResult.engine,
        providerModel: engineResult.providerModel,
        detectedIntent: response.detectedIntent,
        suggestedAction: response.nextAction,
        executedAction: isNous
          ? actionResult
          : shouldHandoff
            ? 'HUMAN_HANDOFF_CREATED_AND_MESSAGE_SENT'
            : response.nextAction === 'solicitar_cotizacion_humana'
              ? 'QUOTE_TASK_CREATED_AND_MESSAGE_SENT'
              : 'MESSAGE_SENT',
        outputValidation: 'passed',
        ...(isNous
          ? { proposalRejections: reviewedProposal?.rejections, actionResult }
          : {}),
        messageParts: sentParts,
        latencyMs,
      }),
    );
  }

  private async reconcileDeliveryProfile(
    data: AutoReplyJobData,
    sourceMessageId: string,
    recoveredInbound: {
      id: string;
      createdAt: Date;
      rawPayload: Prisma.JsonValue | null;
    },
    turnProfile?: CommercialProfile,
  ) {
    const progress = await this.deliveries.getBatchProgress(sourceMessageId);
    const metadata = progress?.metadata;
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
      return undefined;
    const stored = metadata.commercialResolution;
    if (!stored || typeof stored !== 'object' || Array.isArray(stored))
      return undefined;
    if (await this.hasNewerInbound(data.conversationId, recoveredInbound))
      return undefined;
    // This record is written by this worker before dispatch, using the reviewed snapshot.
    // Recovery only applies persisted resolutions; it never calls the model or creates tasks.
    const resolution = stored as unknown as {
      pendingQuestions: PendingQuestion[];
      resolvedByOperation: PendingQuestion[];
      resolvedByPart: PendingQuestion[][];
      resolvedBySpan?: {
        partIndexes: number[];
        questions: PendingQuestion[];
      }[];
    };
    if (
      !progress.confirmedPartIndexes.length &&
      !resolution.pendingQuestions.length
    )
      return undefined;
    const resolved = new Set(resolution.resolvedByOperation);
    for (const index of progress.confirmedPartIndexes) {
      for (const question of resolution.resolvedByPart[index] ?? [])
        resolved.add(question);
    }
    for (const span of resolution.resolvedBySpan ?? []) {
      if (
        span.partIndexes.every((index) =>
          progress.confirmedPartIndexes.includes(index),
        )
      ) {
        for (const question of span.questions) resolved.add(question);
      }
    }
    const lead = await this.prisma.lead.findFirst({
      where: { contactId: data.contactId },
      orderBy: { createdAt: 'desc' },
    });
    const canonical = this.commercialProfileFromMetadata(lead?.metadata);
    const profile: CommercialProfile = {
      ...(progress.confirmedPartIndexes.length ? turnProfile : {}),
      pendingQuestions: [
        ...new Set([
          ...(canonical?.pendingQuestions ?? []),
          ...resolution.pendingQuestions,
        ]),
      ].filter((question) => !resolved.has(question)),
    };
    // Recovery does not replay free-text profile data or append identical history.
    if (
      canonical &&
      Object.entries(profile).every(
        ([key, value]) =>
          JSON.stringify(canonical[key as keyof CommercialProfile]) ===
          JSON.stringify(value),
      )
    )
      return lead ?? undefined;
    if (await this.hasNewerInbound(data.conversationId, recoveredInbound))
      return undefined;
    return this.leads.recordCommercialProfileFromConversation({
      contactId: data.contactId,
      conversationId: data.conversationId,
      sourceMessageId,
      profile,
    });
  }

  /** Persist only the indexes needed to prove a claim spanning physical parts. */
  private commercialResolutionSpans(
    parts: string[],
    pending: PendingQuestion[],
    snapshot: CommercialSnapshot,
  ) {
    const text = parts.join(' ');
    let offset = 0;
    const boundaries = parts.map((part) => {
      const start = offset;
      offset += part.length + 1;
      return { start, end: offset - 1 };
    });
    offset = 0;
    const proofs: { partIndexes: number[]; questions: PendingQuestion[] }[] =
      [];
    // Classify complete clauses, then require every physical part containing them.
    // A fragment such as "3 meses" must not turn support coverage into a deadline.
    for (const clause of commercialClauses(text)) {
      const start = text.indexOf(clause, offset);
      const end = start + clause.length;
      offset = end;
      const remaining = this.commercialPolicy.remainingPendingQuestions(
        pending,
        clause,
        { snapshot },
      );
      const questions = pending.filter(
        (question) => !remaining.includes(question),
      );
      const partIndexes = boundaries.flatMap((boundary, index) =>
        boundary.start < end && boundary.end > start ? [index] : [],
      );
      if (questions.length && partIndexes.length)
        proofs.push({ partIndexes, questions });
    }
    return proofs;
  }

  private replyDelay(messageLength: number, isInitialReply: boolean): number {
    void messageLength;
    const key = isInitialReply
      ? 'AI_INITIAL_REPLY_DELAY_MS'
      : 'AI_REPLY_DELAY_MS';
    const configured = Number(this.config.get(key));
    return Number.isSafeInteger(configured) && configured >= 0
      ? configured
      : isInitialReply
        ? 10_000
        : 2000;
  }

  private positiveInteger(key: string, fallback: number): number {
    const value = Number(this.config.get(key));
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
  }

  private async hasNewerInbound(
    conversationId: string,
    inbound: {
      id: string;
      createdAt: Date;
      rawPayload: Prisma.JsonValue | null;
    },
  ): Promise<boolean> {
    const candidates = await this.prisma.message.findMany({
      where: {
        conversationId,
        direction: MessageDirection.INBOUND,
        sender: MessageSender.CONTACT,
      },
      orderBy: { createdAt: 'desc' },
      take: 30,
      select: { id: true, createdAt: true, rawPayload: true },
    });
    const inboundTime =
      this.providerTimestamp(inbound.rawPayload) ?? inbound.createdAt;
    return candidates.some((candidate) => {
      if (candidate.id === inbound.id) return false;
      const candidateTime =
        this.providerTimestamp(candidate.rawPayload) ?? candidate.createdAt;
      return (
        candidateTime.getTime() > inboundTime.getTime() ||
        (candidateTime.getTime() === inboundTime.getTime() &&
          candidate.createdAt.getTime() > inbound.createdAt.getTime())
      );
    });
  }

  private async buildConversationContext(
    contactId: string,
    conversationId: string,
    excludedMessageIds: string[],
  ) {
    const [recentMessages, state, lead, pendingTasks, completedTasks] =
      await Promise.all([
        this.prisma.message.findMany({
          where: { conversationId, NOT: { id: { in: excludedMessageIds } } },
          orderBy: { createdAt: 'desc' },
          take: 20,
          select: {
            direction: true,
            content: true,
            createdAt: true,
            rawPayload: true,
            metadata: true,
          },
        }),
        this.prisma.conversationState.findUnique({ where: { conversationId } }),
        this.prisma.lead.findFirst({
          where: { contactId },
          orderBy: { createdAt: 'desc' },
        }),
        this.prisma.task.findMany({
          where: {
            conversationId,
            status: { in: [TaskStatus.PENDING, TaskStatus.IN_PROGRESS] },
          },
          orderBy: { createdAt: 'desc' },
          take: 5,
          select: { type: true, status: true, dueAt: true },
        }),
        this.prisma.task.findMany({
          where: { conversationId, status: TaskStatus.COMPLETED },
          orderBy: { completedAt: 'desc' },
          take: 3,
          select: { type: true, completedAt: true },
        }),
      ]);
    const orderedMessages = recentMessages.sort((left, right) => {
      const leftTime =
        this.providerTimestamp(left.rawPayload) ?? left.createdAt;
      const rightTime =
        this.providerTimestamp(right.rawPayload) ?? right.createdAt;
      return leftTime.getTime() - rightTime.getTime();
    });
    const recentCampaignMessages = orderedMessages
      .filter((message) => message.direction === MessageDirection.INBOUND)
      .map((message) => ({
        content: redactPaymentMessageForAi(
          message.content || '',
          message.metadata,
        ),
        occurredAt:
          this.providerTimestamp(message.rawPayload) ?? message.createdAt,
      }));
    const recentAttribution = [...orderedMessages].reverse().find((message) => {
      const metadata = message.metadata;
      return (
        message.direction === MessageDirection.INBOUND &&
        metadata !== null &&
        typeof metadata === 'object' &&
        !Array.isArray(metadata) &&
        'pilotOrigin' in metadata
      );
    });
    const historicalAdAttribution = recentAttribution
      ? undefined
      : (
          (await this.prisma.message.findMany({
            where: {
              conversationId,
              direction: MessageDirection.INBOUND,
              id: { notIn: excludedMessageIds },
              createdAt: { gte: new Date(Date.now() - 7 * 86_400_000) },
              metadata: { path: ['pilotOrigin'], equals: 'meta_ad' },
            },
            orderBy: { createdAt: 'desc' },
            take: 1,
            select: { metadata: true, createdAt: true },
          })) ?? []
        ).find((message) => {
          const metadata = message.metadata;
          return (
            metadata !== null &&
            typeof metadata === 'object' &&
            !Array.isArray(metadata) &&
            'pilotOrigin' in metadata
          );
        });
    const latestAttribution = recentAttribution ?? historicalAdAttribution;
    const conversationHistory = orderedMessages.reduce<
      Array<{ role: 'user' | 'assistant'; content: string }>
    >((history, message) => {
      const role =
        message.direction === MessageDirection.INBOUND ? 'user' : 'assistant';
      const content = redactPaymentMessageForAi(
        message.content || '',
        message.metadata,
      );
      const previous = history.at(-1);
      if (previous?.role === role) {
        previous.content = `${previous.content}\n\n${content}`.trim();
      } else {
        history.push({ role, content });
      }
      return history;
    }, []);
    return {
      recentMessages: conversationHistory,
      recentCampaignMessages,
      recentAttribution: latestAttribution
        ? {
            metadata: latestAttribution.metadata,
            occurredAt: latestAttribution.createdAt,
          }
        : undefined,
      conversationSummary: state?.summary || undefined,
      leadStage: lead?.stage || state?.leadStage || undefined,
      productOfInterest: lead?.productOfInterest || undefined,
      leadId: lead?.id,
      commercialProfile: this.commercialProfileFromMetadata(lead?.metadata),
      recentProfileChanges: this.recentProfileChanges(lead?.metadata),
      pendingActions: pendingTasks.map((task) => ({
        type: task.type,
        status: task.status,
        dueAt: task.dueAt?.toISOString(),
      })),
      recentCompletedActions: completedTasks.map((task) => ({
        type: task.type,
        completedAt: task.completedAt?.toISOString(),
      })),
    };
  }

  private providerTimestamp(
    rawPayload: Prisma.JsonValue | null,
  ): Date | undefined {
    if (
      !rawPayload ||
      typeof rawPayload !== 'object' ||
      Array.isArray(rawPayload)
    ) {
      return undefined;
    }
    const timestamp = (rawPayload as Record<string, unknown>).timestamp;
    if (typeof timestamp !== 'string' || !/^\d{9,13}$/.test(timestamp))
      return undefined;
    const numeric = Number(timestamp);
    const date = new Date(timestamp.length <= 10 ? numeric * 1000 : numeric);
    return Number.isNaN(date.getTime()) ? undefined : date;
  }

  private hasEnoughScopeForQuote(profile?: CommercialProfile): boolean {
    if (!profile?.service || !profile.need) return false;
    return Boolean(
      profile.sector ||
      profile.company ||
      profile.currentSituation ||
      profile.users ||
      profile.productCount ||
      profile.paymentNeeds ||
      profile.shippingNeeds ||
      profile.inventoryNeeds ||
      profile.integrations ||
      profile.timeline ||
      profile.location,
    );
  }

  private async requestStoppedNousReview(
    data: AutoReplyJobData,
    sourceMessageId: string,
    confirmedParts: number,
  ): Promise<void> {
    const summary =
      confirmedParts > 0
        ? 'La respuesta de Nous quedó incompleta al detener el piloto; revisar y continuar manualmente.'
        : 'La respuesta de Nous se detuvo antes del envío; revisar y continuar manualmente.';
    const task = await this.tasks.requestHermesReview({
      conversationId: data.conversationId,
      contactId: data.contactId,
      sourceMessageId,
      category: 'CONTEXT_ERROR',
      code: 'NOUS_PILOT_STOPPED',
      summary,
    });
    await this.persistHermesIncident(
      data.conversationId,
      toIncidentMetadata(
        {
          category: 'CONTEXT_ERROR',
          code: 'NOUS_PILOT_STOPPED',
          summary,
          attempts: 0,
          recovered: false,
          requiresHumanReview: true,
        },
        sourceMessageId,
        task.id,
      ),
    );
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: data.conversationId },
      select: { status: true },
    });
    if (conversation && conversation.status !== ConversationStatus.CLOSED) {
      await this.handoffs.create({
        conversationId: data.conversationId,
        reason: HandoffReason.INFO_ERROR,
        reasonDetail:
          'La respuesta de Nous se detuvo; requiere atención humana.',
      });
    }
  }

  private async persistHermesIncident(
    conversationId: string,
    incident: HermesIncidentMetadata,
  ): Promise<void> {
    const current = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { metadata: true },
    });
    const existing =
      current?.metadata &&
      typeof current.metadata === 'object' &&
      !Array.isArray(current.metadata)
        ? (current.metadata as Record<string, unknown>)
        : {};
    await this.prisma.conversation.update({
      where: { id: conversationId },
      data: {
        metadata: {
          ...existing,
          lastHermesIncident: incident,
        },
      },
    });
  }

  private async sendAndPersist(params: {
    conversationId: string;
    contactId: string;
    sourceMessageId: string;
    inboundWamid?: string | null;
    content: string;
    metadata: Record<string, unknown>;
    allowHandedOff: boolean;
  }) {
    await this.showTypingIndicator(params.inboundWamid);
    await this.deliveries.prepareBatch({
      deliveryKind: 'SYSTEM_NOTICE',
      conversationId: params.conversationId,
      contactId: params.contactId,
      sourceMessageId: params.sourceMessageId,
      sender: 'SYSTEM',
      allowHandedOff: params.allowHandedOff,
      parts: [
        {
          partIndex: 0,
          content: params.content,
          metadata: params.metadata,
        },
      ],
    });
    return this.deliveries.deliverPreparedBatch(params.sourceMessageId);
  }

  private async hasConversationStatus(
    conversationId: string,
    allowedStatuses: ConversationStatus[],
  ): Promise<boolean> {
    const current = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { status: true },
    });
    return Boolean(current && allowedStatuses.includes(current.status));
  }

  private logSkip(
    data: AutoReplyJobData,
    reason: string,
    details: Record<string, unknown> = {},
  ): void {
    this.logger.warn(
      JSON.stringify({
        event: 'auto_reply_skipped',
        reason,
        conversationId: data.conversationId,
        correlationId: data.inboundMessageId,
        ...details,
      }),
    );
  }

  private async showTypingIndicator(
    inboundWamid?: string | null,
  ): Promise<void> {
    if (!inboundWamid) return;
    await this.meta.showTypingIndicator(inboundWamid);
  }

  private polishInitialGreeting(input: {
    reply: string;
    customerMessage: string;
    contactName: string;
    firstReply: boolean;
    customerHistory?: string[];
    greetNormally?: boolean;
    safetyMessage?: string;
  }): string {
    if (isSensitiveGreetingTurn(input.safetyMessage ?? input.customerMessage, input.reply)) return input.reply;
    return polishCustomerGreeting({
      reply: input.reply,
      customerMessage: input.customerMessage,
      firstReply: input.firstReply,
      greetNormally: input.greetNormally,
      safetyMessage: input.safetyMessage,
      contactName: input.contactName,
      salutation: resolveCustomerSalutation(
        input.contactName,
        explicitSalutationPreference([
          ...(input.customerHistory ?? []),
          input.customerMessage,
        ]),
      ),
    });
  }

  private async persistConversationState(
    conversationId: string,
    response: {
      detectedIntent?: string;
      nextAction?: string;
      suggestedTags?: string[];
    },
  ): Promise<void> {
    await this.prisma.conversationState.upsert({
      where: { conversationId },
      update: {
        detectedIntent: response.detectedIntent,
        nextSuggestedAction: response.nextAction,
        commercialTags: response.suggestedTags || [],
      },
      create: {
        conversationId,
        detectedIntent: response.detectedIntent,
        nextSuggestedAction: response.nextAction,
        commercialTags: response.suggestedTags || [],
      },
    });
  }

  private commercialProfileFromMetadata(
    metadata: unknown,
  ): CommercialProfile | undefined {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
      return undefined;
    }
    const profile = (metadata as Record<string, unknown>).commercialProfile;
    return profile && typeof profile === 'object' && !Array.isArray(profile)
      ? profile
      : undefined;
  }

  private recentProfileChanges(
    metadata: unknown,
  ): Array<Record<string, string>> {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata))
      return [];
    const history = (metadata as Record<string, unknown>)
      .commercialProfileHistory;
    if (!Array.isArray(history)) return [];
    const safeKeys = new Set([
      'service',
      'sector',
      'need',
      'currentSituation',
      'users',
      'productCount',
      'paymentNeeds',
      'shippingNeeds',
      'inventoryNeeds',
      'domainStatus',
      'corporateEmailNeeds',
      'integrations',
      'budget',
      'timeline',
      'contactPreference',
      'lastObjection',
    ]);
    return history
      .slice(-3)
      .map((entry: unknown) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry))
          return {};
        const changes = (entry as Record<string, unknown>).changes;
        if (!changes || typeof changes !== 'object' || Array.isArray(changes))
          return {};
        return Object.fromEntries(
          Object.entries(changes)
            .filter(
              ([key, value]) => safeKeys.has(key) && typeof value === 'string',
            )
            .map(([key, value]) => [key, (value as string).slice(0, 160)]),
        );
      })
      .filter((entry) => Object.keys(entry).length > 0);
  }

  private checkHandoffSignals(
    message: string,
    detectedIntent?: string,
  ): boolean {
    const keywords = this.csvConfig('HANDOFF_KEYWORDS', [
      'hablar con humano',
      'hablar con persona',
      'agente real',
      'descuento especial',
      'cotización compleja',
      'precio corporativo',
    ]);
    const intents = this.csvConfig('HANDOFF_INTENTS', [
      'solicitud_humano',
      'queja',
      'reclamo',
      'pago_fallido',
      'negociacion_especial',
    ]);
    const normalizedIntent = detectedIntent?.trim().toLocaleLowerCase('es');
    // Un fallo del proveedor o de validación no expresa que el cliente necesite
    // atención humana. Nunca crear un handoff comercial por un error técnico.
    if (normalizedIntent === 'error') return false;
    if (normalizedIntent === 'queja' || normalizedIntent === 'reclamo')
      return requiresComplaintHandoff(message);
    return (
      keywords.some((keyword) =>
        message.toLocaleLowerCase('es').includes(keyword),
      ) || Boolean(normalizedIntent && intents.includes(normalizedIntent))
    );
  }

  private shouldQualifyLead(detectedIntent?: string): boolean {
    return Boolean(
      detectedIntent &&
      this.csvConfig('LEAD_QUALIFICATION_INTENTS', [
        'consulta_precio',
        'cotizacion',
        'agendar_cita',
        'pago',
      ]).includes(detectedIntent.trim().toLowerCase()),
    );
  }

  private containsUnbackedFollowupPromise(response: string): boolean {
    const normalized = response
      .toLocaleLowerCase('es')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\s+/g, ' ');
    return (
      /\b(?:confirmaremos|revisaremos|contactaremos|responderemos)\b/.test(
        normalized,
      ) ||
      /\b(?:permita(?:me)?|voy a|vamos a)\b.{0,45}\b(?:consultar|revisar|confirmar)\b/.test(
        normalized,
      )
    );
  }

  private csvConfig(key: string, defaults: string[]): string[] {
    const configured = this.config.get<string>(key);
    return (configured ? configured.split(',') : defaults)
      .map((value) => value.trim().toLocaleLowerCase('es'))
      .filter(Boolean);
  }

  private handoffReason(detectedIntent?: string): HandoffReason {
    const intent = detectedIntent?.trim().toLocaleLowerCase('es');
    if (intent === 'queja' || intent === 'reclamo')
      return HandoffReason.COMPLAINT;
    if (intent === 'pago_fallido') return HandoffReason.PAYMENT_ISSUE;
    if (intent === 'negociacion_especial') return HandoffReason.B2B_NEGOTIATION;
    return HandoffReason.CUSTOM;
  }
}
