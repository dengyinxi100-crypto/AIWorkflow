import { safeStorage } from "electron";
import type { SecretCipher } from "./secret-cipher";

export class ElectronSecretCipher implements SecretCipher {
  async isEncryptionAvailable(): Promise<boolean> {
    // 部分 Windows 环境没有 async 密钥环，但同步 DPAPI 仍可用；两者取其一即可持久保存
    return (await safeStorage.isAsyncEncryptionAvailable()) || safeStorage.isEncryptionAvailable();
  }

  async encrypt(plainText: string): Promise<Buffer> {
    if (!plainText) return Buffer.alloc(0);
    if (await safeStorage.isAsyncEncryptionAvailable()) {
      return safeStorage.encryptStringAsync(plainText);
    }
    if (safeStorage.isEncryptionAvailable()) {
      return safeStorage.encryptString(plainText);
    }
    throw new Error("Windows 安全存储当前不可用，已停止保存以保护 API Key");
  }

  async decrypt(encrypted: Buffer): Promise<string> {
    if (encrypted.length === 0) return "";
    if (await safeStorage.isAsyncEncryptionAvailable()) {
      const decrypted = await safeStorage.decryptStringAsync(encrypted);
      return decrypted.result;
    }
    if (safeStorage.isEncryptionAvailable()) {
      return safeStorage.decryptString(encrypted);
    }
    throw new Error("Windows 安全存储当前不可用，无法读取 API Key");
  }
}
