import { Logger } from '@nestjs/common';
import {
  WebSocketGateway,
  WebSocketServer,
  type OnGatewayConnection,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import { AccessTokenVerifier } from '@finfusion/platform';
import { loadNotifyEnv } from '../config/env.js';

/**
 * Real-time in-app notifications over Socket.IO. Clients connect with their
 * access token; on success they join a private room `user:<sub>` and receive
 * `notification` events as they arrive.
 */
@WebSocketGateway({ path: '/ws/notifications', cors: { origin: '*' } })
export class NotificationGateway implements OnGatewayConnection {
  private readonly logger = new Logger('NotificationGateway');
  private verifier: AccessTokenVerifier | null = null;
  @WebSocketServer() server!: Server;

  async handleConnection(client: Socket): Promise<void> {
    try {
      const token =
        (client.handshake.auth?.token as string | undefined) ??
        (client.handshake.query?.token as string | undefined);
      if (!token) throw new Error('missing token');
      // The platform's own check, so a token signed after a key rotation is
      // accepted here exactly as it is by every HTTP route (Phase 0–7 audit).
      this.verifier ??= new AccessTokenVerifier(loadNotifyEnv().JWT_PUBLIC_KEY);
      const payload = await this.verifier.verify(token);
      const room = `user:${payload.sub}`;
      await client.join(room);
      this.logger.debug(`ws connected: ${room}`);
    } catch {
      this.logger.debug('ws rejected: invalid token');
      client.disconnect(true);
    }
  }

  /** Push a notification to a user's connected clients. */
  emitToUser(userId: string, event: string, data: unknown): void {
    this.server?.to(`user:${userId}`).emit(event, data);
  }
}
