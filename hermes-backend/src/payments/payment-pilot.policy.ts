import { ConfigService } from '@nestjs/config';

/** Never log allowlist contents. An explicit pilot cannot fall back to global mode. */
export function paymentPilotAllows(
  config: ConfigService | undefined,
  conversationId: string,
  contactId: string,
): boolean {
  const raw = config?.get<string>('PAYMENTS_TRANSFER_PILOT_ALLOWLIST');
  if (raw === undefined)
    return config?.get<string>('PAYMENTS_TRANSFER_PILOT_MODE') !== 'true';
  try {
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries) || entries.length === 0) return false;
    if (
      !entries.every((entry: unknown) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry))
          return false;
        const item = entry as Record<string, unknown>;
        return (
          Object.keys(item).length === 2 &&
          typeof item.conversationId === 'string' &&
          item.conversationId.length > 0 &&
          item.conversationId.trim() === item.conversationId &&
          typeof item.contactId === 'string' &&
          item.contactId.length > 0 &&
          item.contactId.trim() === item.contactId
        );
      })
    )
      return false;
    return entries.some(
      (entry: { conversationId: string; contactId: string }) =>
        entry.conversationId === conversationId &&
        entry.contactId === contactId,
    );
  } catch {
    return false;
  }
}
