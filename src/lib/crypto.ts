import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/** Matches the cred* columns on Mailbox. All binary fields are base64. */
export interface SealedSecret {
  ciphertext: string;
  iv: string;
  authTag: string;
  keyVersion: number;
}

/** AES-256-GCM with versioned keys, so keys can be rotated without downtime. */
export class SecretBox {
  constructor(
    private readonly keys: ReadonlyMap<number, Buffer>,
    private readonly activeVersion: number,
  ) {
    if (!keys.has(activeVersion)) {
      throw new Error(
        `No credential key for active version ${activeVersion}: set CREDENTIAL_KEY_V${activeVersion} to 32 random bytes, base64-encoded (see .env.example)`,
      );
    }
  }

  seal(value: unknown): SealedSecret {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key(this.activeVersion), iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return {
      ciphertext: ciphertext.toString('base64'),
      iv: iv.toString('base64'),
      authTag: cipher.getAuthTag().toString('base64'),
      keyVersion: this.activeVersion,
    };
  }

  open<T>(sealed: SealedSecret): T {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.key(sealed.keyVersion),
      Buffer.from(sealed.iv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(sealed.authTag, 'base64'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(sealed.ciphertext, 'base64')),
      decipher.final(),
    ]);
    return JSON.parse(plaintext.toString('utf8')) as T;
  }

  private key(version: number): Buffer {
    const key = this.keys.get(version);
    if (!key) throw new Error(`No credential key for version ${version}`);
    return key;
  }
}
