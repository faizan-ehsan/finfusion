import { Injectable } from '@nestjs/common';
import { hash, verify, Algorithm } from '@node-rs/argon2';

/**
 * Password hashing with argon2id (via @node-rs/argon2 — prebuilt binaries, no
 * native build tools required). Parameters follow OWASP guidance.
 */
@Injectable()
export class PasswordService {
  private readonly options = {
    algorithm: Algorithm.Argon2id,
    memoryCost: 19456, // 19 MiB
    timeCost: 2,
    parallelism: 1,
  };

  hash(plain: string): Promise<string> {
    return hash(plain, this.options);
  }

  async verify(hashString: string, plain: string): Promise<boolean> {
    try {
      return await verify(hashString, plain);
    } catch {
      return false;
    }
  }
}
