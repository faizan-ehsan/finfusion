import { Injectable, Inject, NotFoundException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { DB, type AuthDb } from '../db/db.module.js';
import { devices, users } from '../db/schema.js';
import { AuditService } from '../audit/audit.service.js';

@Injectable()
export class DeviceService {
  constructor(
    @Inject(DB) private readonly handle: AuthDb,
    private readonly audit: AuditService,
  ) {}

  private get db() {
    return this.handle.db;
  }

  list(userId: string) {
    return this.db
      .select({
        id: devices.id,
        name: devices.name,
        trusted: devices.trusted,
        firstSeenAt: devices.firstSeenAt,
        lastSeenAt: devices.lastSeenAt,
      })
      .from(devices)
      .where(eq(devices.userId, userId));
  }

  async setTrusted(userId: string, deviceId: string, trusted: boolean): Promise<void> {
    const [d] = await this.db
      .select()
      .from(devices)
      .where(and(eq(devices.id, deviceId), eq(devices.userId, userId)))
      .limit(1);
    if (!d) throw new NotFoundException('Device not found');
    await this.db.update(devices).set({ trusted }).where(eq(devices.id, deviceId));
    await this.audit.record({ userId, action: trusted ? 'device_trusted' : 'device_untrusted', outcome: 'success', detail: { deviceId } });
  }

  async remove(userId: string, deviceId: string): Promise<void> {
    const [d] = await this.db
      .select()
      .from(devices)
      .where(and(eq(devices.id, deviceId), eq(devices.userId, userId)))
      .limit(1);
    if (!d) throw new NotFoundException('Device not found');
    await this.db.delete(devices).where(eq(devices.id, deviceId));
    await this.audit.record({ userId, action: 'device_removed', outcome: 'success', detail: { deviceId } });
  }

  async getAntiPhishingCode(userId: string): Promise<string | null> {
    const [u] = await this.db
      .select({ code: users.antiPhishingCode })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return u?.code ?? null;
  }

  async setAntiPhishingCode(userId: string, code: string): Promise<void> {
    await this.db.update(users).set({ antiPhishingCode: code }).where(eq(users.id, userId));
    await this.audit.record({ userId, action: 'anti_phishing_changed', outcome: 'success' });
  }
}
