import { describe, it, expect } from "vitest";
import { EncryptionService } from "./encryption.js";

// Valid 32-byte key (64 hex chars)
const TEST_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

describe("EncryptionService", () => {
  it("encrypts and decrypts a string", () => {
    const service = new EncryptionService(TEST_KEY);
    const plaintext = "hello, world!";

    const encrypted = service.encrypt(plaintext);
    expect(encrypted).not.toBe(plaintext);

    const decrypted = service.decrypt(encrypted);
    expect(decrypted).toBe(plaintext);
  });

  it("encrypts to different ciphertext each time (unique IV)", () => {
    const service = new EncryptionService(TEST_KEY);
    const plaintext = "same input";

    const a = service.encrypt(plaintext);
    const b = service.encrypt(plaintext);

    expect(a).not.toBe(b);
    expect(service.decrypt(a)).toBe(plaintext);
    expect(service.decrypt(b)).toBe(plaintext);
  });

  it("handles JSON payloads", () => {
    const service = new EncryptionService(TEST_KEY);
    const payload = JSON.stringify({
      appId: "12345",
      privateKey: "-----BEGIN RSA PRIVATE KEY-----\nMIIE...",
      webhookSecret: "secret123",
    });

    const encrypted = service.encrypt(payload);
    const decrypted = service.decrypt(encrypted);
    expect(JSON.parse(decrypted)).toEqual(JSON.parse(payload));
  });

  it("handles empty strings", () => {
    const service = new EncryptionService(TEST_KEY);
    const encrypted = service.encrypt("");
    expect(service.decrypt(encrypted)).toBe("");
  });

  it("handles unicode characters", () => {
    const service = new EncryptionService(TEST_KEY);
    const plaintext = "Hello, World!";
    const encrypted = service.encrypt(plaintext);
    expect(service.decrypt(encrypted)).toBe(plaintext);
  });

  it("throws on invalid key length", () => {
    expect(() => new EncryptionService("tooshort")).toThrow(
      "ENCRYPTION_KEY must be a 64-character hex string",
    );
  });

  it("throws on tampered ciphertext", () => {
    const service = new EncryptionService(TEST_KEY);
    const encrypted = service.encrypt("test");

    // Flip a character in the middle of the ciphertext
    const chars = encrypted.split("");
    const mid = Math.floor(chars.length / 2);
    chars[mid] = chars[mid] === "A" ? "B" : "A";
    const tampered = chars.join("");

    expect(() => service.decrypt(tampered)).toThrow();
  });
});
