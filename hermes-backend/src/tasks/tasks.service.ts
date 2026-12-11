import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CreateTaskDto } from './dto/create-task.dto';
import { UpdateTaskDto } from './dto/update-task.dto';
import { Meeting, Prisma, TaskStatus, TaskType } from '@prisma/client';
import {
  HermesDiagnosticCategory,
  sanitizeDiagnosticSummary,
} from '../hermes/hermes-diagnostics';

const PUBLIC_ASSIGNEE_SELECT = {
  id: true,
  name: true,
  email: true,
  role: true,
} satisfies Prisma.UserSelect;

@Injectable()
export class TasksService {
  constructor(private readonly prisma: PrismaService) {}

  async syncMeeting(tx: Prisma.TransactionClient, meeting: Meeting) {
    const data = {
      conversationId: meeting.conversationId,
      leadId: meeting.leadId,
      type: TaskType.APPOINTMENT,
      status:
        meeting.status === 'CANCELLED'
          ? TaskStatus.CANCELLED
          : TaskStatus.PENDING,
      title: 'Reunión comercial por Google Meet',
      description: meeting.meetUrl,
      dueAt: meeting.startAt,
      metadata: { meetingId: meeting.id, googleEventId: meeting.googleEventId },
    };
    return meeting.taskId
      ? tx.task.update({ where: { id: meeting.taskId }, data })
      : tx.task.create({ data });
  }

  async create(dto: CreateTaskDto) {
    const include = {
      lead: true,
      conversation: true,
      assignedUser: { select: PUBLIC_ASSIGNEE_SELECT },
    };
    const data = {
      ...dto,
      dueAt: dto.dueAt ? new Date(dto.dueAt) : undefined,
      // Never accept provenance from the HTTP payload, including extra runtime fields.
      originChannel: 'standalone',
    };

    // Keep the standalone path usable without requiring a transaction.
    if (!dto.leadId && !dto.conversationId) {
      const task = await this.prisma.task.create({ data, include });
      const response = { ...task };
      Reflect.deleteProperty(response, 'originChannel');
      return response;
    }

    const task = await this.prisma.$transaction(async (tx) => {
      // Lock both identities until insertion so concurrent changes cannot swap
      // a lead's conversation/contact or a conversation's channel/contact.
      const lead = dto.leadId
        ? (
            await tx.$queryRaw<
              Array<{ contactId: string; conversationId: string | null }>
            >`SELECT "contactId", "conversationId" FROM "leads" WHERE "id" = ${dto.leadId} FOR SHARE`
          )[0]
        : undefined;
      if (dto.leadId && !lead) {
        throw new NotFoundException('Lead no encontrado');
      }
      if (
        lead?.conversationId &&
        dto.conversationId &&
        lead.conversationId !== dto.conversationId
      ) {
        throw new BadRequestException('El lead pertenece a otra conversación');
      }

      const conversationId = dto.conversationId ?? lead?.conversationId;
      const conversation = conversationId
        ? (
            await tx.$queryRaw<
              Array<{ contactId: string; channel: string }>
            >`SELECT "contactId", "channel" FROM "conversations" WHERE "id" = ${conversationId} FOR SHARE`
          )[0]
        : undefined;
      if (conversationId && !conversation) {
        throw new NotFoundException('Conversación no encontrada');
      }
      if (conversation && conversation.channel !== 'whatsapp') {
        throw new BadRequestException(
          'Solo se admiten conversaciones de WhatsApp',
        );
      }
      if (lead && conversation && lead.contactId !== conversation.contactId) {
        throw new BadRequestException(
          'El lead y la conversación pertenecen a contactos distintos',
        );
      }

      const taskData = {
        ...data,
        originChannel: conversation ? 'whatsapp' : 'standalone',
      };
      return tx.task.create({ data: taskData, include });
    });
    const response = { ...task };
    Reflect.deleteProperty(response, 'originChannel');
    return response;
  }

  /**
   * Registra una solicitud real de llamada sin presentarla como una reserva.
   * El bloqueo por conversación y los IDs de mensaje en metadata hacen que los
   * reintentos del worker no dupliquen tareas.
   */
  async requestCallback(params: {
    conversationId: string;
    leadId?: string;
    contactId: string;
    sourceMessageId: string;
    requestedAt?: Date;
  }) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${params.conversationId}))`;
      await this.requireWhatsAppConversation(
        tx,
        params.conversationId,
        params.contactId,
        params.leadId,
      );
      const existing = await tx.task.findFirst({
        where: {
          conversationId: params.conversationId,
          AND: [
            { OR: [{ originChannel: null }, { originChannel: 'whatsapp' }] },
            {
              OR: [
                { leadId: null },
                {
                  lead: {
                    contactId: params.contactId,
                    OR: [
                      { conversationId: null },
                      { conversation: { channel: 'whatsapp' } },
                    ],
                  },
                },
              ],
            },
          ],
          type: TaskType.CALLBACK,
          status: { in: [TaskStatus.PENDING, TaskStatus.IN_PROGRESS] },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (existing?.leadId && existing.leadId !== params.leadId) {
        await this.requireWhatsAppConversation(
          tx,
          params.conversationId,
          params.contactId,
          existing.leadId,
        );
      }
      const previousMetadata = this.objectMetadata(existing?.metadata);
      const sourceMessageIds = Array.isArray(previousMetadata.sourceMessageIds)
        ? previousMetadata.sourceMessageIds.filter(
            (value): value is string => typeof value === 'string',
          )
        : [];
      if (existing && sourceMessageIds.includes(params.sourceMessageId)) {
        return existing;
      }
      const metadata = {
        ...previousMetadata,
        actionStatus: 'PENDING_CONFIRMATION',
        requestedChannel: 'WHATSAPP_CALL',
        phoneSource: 'WHATSAPP_CONTACT',
        contactId: params.contactId,
        sourceMessageIds: [...sourceMessageIds, params.sourceMessageId].slice(
          -20,
        ),
      } as Prisma.InputJsonValue;

      if (existing) {
        return tx.task.update({
          where: { id: existing.id },
          data: {
            leadId: params.leadId ?? existing.leadId,
            dueAt: params.requestedAt ?? existing.dueAt,
            description: params.requestedAt
              ? `Llamada solicitada por WhatsApp para ${params.requestedAt.toISOString()}; pendiente de confirmación.`
              : existing.description,
            metadata,
          },
        });
      }

      return tx.task.create({
        data: {
          conversationId: params.conversationId,
          originChannel: 'whatsapp',
          leadId: params.leadId,
          type: TaskType.CALLBACK,
          status: TaskStatus.PENDING,
          title: 'Confirmar solicitud de llamada por WhatsApp',
          description: params.requestedAt
            ? `Llamada solicitada por WhatsApp para ${params.requestedAt.toISOString()}; pendiente de confirmación.`
            : 'El cliente solicitó una llamada por WhatsApp; falta acordar el horario.',
          dueAt: params.requestedAt,
          metadata,
        },
      });
    });
  }

  /** Registra una cotización humana cuando el catálogo no resolvió precio/plazo. */
  async requestQuote(params: {
    conversationId: string;
    leadId?: string;
    contactId: string;
    sourceMessageId: string;
    scopeSummary?: string;
  }) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${params.conversationId}))`;
      await this.requireWhatsAppConversation(
        tx,
        params.conversationId,
        params.contactId,
        params.leadId,
      );
      const existing = await tx.task.findFirst({
        where: {
          conversationId: params.conversationId,
          AND: [
            { OR: [{ originChannel: null }, { originChannel: 'whatsapp' }] },
            {
              OR: [
                { leadId: null },
                {
                  lead: {
                    contactId: params.contactId,
                    OR: [
                      { conversationId: null },
                      { conversation: { channel: 'whatsapp' } },
                    ],
                  },
                },
              ],
            },
          ],
          type: TaskType.QUOTE,
          status: { in: [TaskStatus.PENDING, TaskStatus.IN_PROGRESS] },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (existing?.leadId && existing.leadId !== params.leadId) {
        await this.requireWhatsAppConversation(
          tx,
          params.conversationId,
          params.contactId,
          existing.leadId,
        );
      }
      const previousMetadata = this.objectMetadata(existing?.metadata);
      const sourceMessageIds = Array.isArray(previousMetadata.sourceMessageIds)
        ? previousMetadata.sourceMessageIds.filter(
            (value): value is string => typeof value === 'string',
          )
        : [];
      if (existing && sourceMessageIds.includes(params.sourceMessageId)) {
        return existing;
      }
      const metadata = {
        ...previousMetadata,
        actionStatus: 'PENDING_REVIEW',
        contactId: params.contactId,
        sourceMessageIds: [...sourceMessageIds, params.sourceMessageId].slice(
          -20,
        ),
      } as Prisma.InputJsonValue;
      const description = params.scopeSummary
        ? `Preparar valoración comercial. Alcance: ${params.scopeSummary.slice(0, 1000)}`
        : 'Preparar valoración comercial con el contexto de la conversación.';

      if (existing) {
        return tx.task.update({
          where: { id: existing.id },
          data: {
            leadId: params.leadId ?? existing.leadId,
            description,
            metadata,
          },
        });
      }
      return tx.task.create({
        data: {
          conversationId: params.conversationId,
          originChannel: 'whatsapp',
          leadId: params.leadId,
          type: TaskType.QUOTE,
          status: TaskStatus.PENDING,
          title: 'Preparar cotización solicitada por WhatsApp',
          description,
          metadata,
        },
      });
    });
  }

  async requestHermesReview(params: {
    conversationId: string;
    leadId?: string;
    contactId: string;
    sourceMessageId: string;
    category: HermesDiagnosticCategory;
    code: string;
    summary: string;
  }) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${params.conversationId}))`;
      await this.requireWhatsAppConversation(
        tx,
        params.conversationId,
        params.contactId,
        params.leadId,
      );
      const existing = await tx.task.findFirst({
        where: {
          conversationId: params.conversationId,
          AND: [
            { OR: [{ originChannel: null }, { originChannel: 'whatsapp' }] },
            {
              OR: [
                { leadId: null },
                {
                  lead: {
                    contactId: params.contactId,
                    OR: [
                      { conversationId: null },
                      { conversation: { channel: 'whatsapp' } },
                    ],
                  },
                },
              ],
            },
          ],
          type: TaskType.GENERAL,
          status: { in: [TaskStatus.PENDING, TaskStatus.IN_PROGRESS] },
          metadata: { path: ['actionStatus'], equals: 'PENDING_REVIEW' },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (existing?.leadId && existing.leadId !== params.leadId) {
        await this.requireWhatsAppConversation(
          tx,
          params.conversationId,
          params.contactId,
          existing.leadId,
        );
      }
      const previousMetadata = this.objectMetadata(existing?.metadata);
      const sourceMessageIds = Array.isArray(previousMetadata.sourceMessageIds)
        ? previousMetadata.sourceMessageIds.filter(
            (value): value is string => typeof value === 'string',
          )
        : [];
      if (existing && sourceMessageIds.includes(params.sourceMessageId)) {
        return existing;
      }

      const summary = sanitizeDiagnosticSummary(params.summary);
      const metadata = {
        category: params.category,
        code: sanitizeDiagnosticSummary(params.code).slice(0, 100),
        summary,
        contactId: params.contactId,
        actionStatus: 'PENDING_REVIEW',
        sourceMessageIds: [...sourceMessageIds, params.sourceMessageId].slice(
          -20,
        ),
      } as Prisma.InputJsonValue;
      const description = summary
        ? `Revisar incidencia de Hermes: ${summary}`
        : 'Revisar incidencia de Hermes asociada a la conversación.';

      if (existing) {
        return tx.task.update({
          where: { id: existing.id },
          data: {
            leadId: params.leadId ?? existing.leadId,
            description,
            metadata,
          },
        });
      }
      return tx.task.create({
        data: {
          conversationId: params.conversationId,
          originChannel: 'whatsapp',
          leadId: params.leadId,
          type: TaskType.GENERAL,
          status: TaskStatus.PENDING,
          title: 'Revisar incidencia de Hermes',
          description,
          metadata,
        },
      });
    });
  }

  private async requireWhatsAppConversation(
    tx: Prisma.TransactionClient,
    conversationId: string,
    contactId: string,
    leadId?: string,
  ): Promise<void> {
    // Lock conversation and any newly supplied lead through create/update;
    // do not trust caller-supplied IDs when attributing or reusing a task.
    const rows = await tx.$queryRaw<
      Array<{ channel: string; contactId: string }>
    >`
      SELECT "channel", "contactId" FROM "conversations" WHERE "id" = ${conversationId} FOR SHARE
    `;
    if (rows[0]?.channel !== 'whatsapp' || rows[0].contactId !== contactId) {
      throw new NotFoundException('Conversación no encontrada');
    }
    if (leadId) {
      const leads = await tx.$queryRaw<
        Array<{ contactId: string; conversationId: string | null }>
      >`
        SELECT "contactId", "conversationId" FROM "leads" WHERE "id" = ${leadId} FOR SHARE
      `;
      if (!leads[0] || leads[0].contactId !== contactId) {
        throw new NotFoundException('Lead no encontrado');
      }
      if (
        leads[0].conversationId &&
        leads[0].conversationId !== conversationId
      ) {
        const prior = await tx.$queryRaw<
          Array<{ channel: string; contactId: string }>
        >`
          SELECT "channel", "contactId" FROM "conversations" WHERE "id" = ${leads[0].conversationId} FOR SHARE
        `;
        if (
          prior[0]?.channel !== 'whatsapp' ||
          prior[0].contactId !== contactId
        ) {
          throw new NotFoundException('Lead no encontrado');
        }
      }
    }
  }

  private objectMetadata(value: Prisma.JsonValue | null | undefined) {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  }

  async findAll(
    page = 1,
    limit = 20,
    status?: TaskStatus,
    assignedUserId?: string,
  ) {
    const skip = (page - 1) * limit;
    const where: Prisma.TaskWhereInput = {};
    if (status) where.status = status;
    if (assignedUserId) where.assignedUserId = assignedUserId;

    const [data, total] = await Promise.all([
      this.prisma.task.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ dueAt: 'asc' }, { createdAt: 'desc' }],
        include: {
          lead: true,
          assignedUser: { select: PUBLIC_ASSIGNEE_SELECT },
        },
      }),
      this.prisma.task.count({ where }),
    ]);

    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  async findOne(id: string) {
    const task = await this.prisma.task.findUnique({
      where: { id },
      include: {
        lead: { include: { contact: true } },
        conversation: true,
        assignedUser: { select: PUBLIC_ASSIGNEE_SELECT },
      },
    });
    if (!task) throw new NotFoundException('Tarea no encontrada');
    return task;
  }

  async update(id: string, dto: UpdateTaskDto) {
    // A relink would leave the stored originChannel behind (or silently rewrite
    // provenance). Task identity and provenance are immutable through this API.
    if (
      Object.prototype.hasOwnProperty.call(dto, 'leadId') ||
      Object.prototype.hasOwnProperty.call(dto, 'conversationId') ||
      Object.prototype.hasOwnProperty.call(dto, 'originChannel')
    ) {
      throw new BadRequestException(
        'No se puede cambiar el lead, la conversación ni el origen de una tarea',
      );
    }
    await this.findOne(id);
    const data: Prisma.TaskUncheckedUpdateInput = { ...dto };
    if (dto.dueAt) data.dueAt = new Date(dto.dueAt);
    if (dto.status === TaskStatus.COMPLETED) data.completedAt = new Date();

    return this.prisma.task.update({
      where: { id },
      data,
      include: { lead: true, assignedUser: { select: PUBLIC_ASSIGNEE_SELECT } },
    });
  }

  async remove(id: string) {
    await this.findOne(id);
    return this.prisma.task.delete({ where: { id } });
  }
}
