/**
 * Independent implementation of the wire-level HKDF/AES-GCM contract recorded
 * in docs/whatsapp-ai-wire-contract.md. No protobuf, account, store or transport
 * access. No whatsmeow source code is copied into this module.
 *
 * Native @bot scope only. Callers own message-secret persistence, trusted JID
 * aliases, protobuf encoding, Signal envelopes and edit-ID fallback selection.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'

const KEY_LENGTH = 32
const IV_LENGTH = 12
const TAG_LENGTH = 16
const EMPTY_SALT = Buffer.alloc(0)
const BOT_INFO = Buffer.from('Bot Message', 'utf8')

export class WhatsAppAiCryptoError extends Error {
	code: string
	constructor(code: string) {
		super(`WhatsApp AI crypto: ${code}`)
		this.name = 'WhatsAppAiCryptoError'
		this.code = code
	}
}

function fail(code: string): never {
	throw new WhatsAppAiCryptoError(code)
}

function optionsObject<T>(value: unknown): T {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		fail('WA_AI_INVALID_INPUT')
	}

	return value as T
}

function bytes(value: unknown, code: string, length?: number) {
	if (!(value instanceof Uint8Array)) fail(code)
	if (length !== undefined && value.byteLength !== length) fail(code)
	return Buffer.from(value)
}

function messageId(value: unknown) {
	if (
		typeof value !== 'string' ||
		!value ||
		Buffer.byteLength(value, 'utf8') > 256 ||
		/[\s\x00-\x1f\x7f]/u.test(value) ||
		Buffer.from(value, 'utf8').toString('utf8') !== value
	) {
		fail('WA_AI_INVALID_MESSAGE_ID')
	}

	return value
}

function nativeBotJid(value: unknown) {
	if (typeof value !== 'string' || !/^\d{1,64}@bot$/.test(value)) {
		fail('WA_AI_INVALID_BOT_JID')
	}

	return value
}

function senderJid(value: unknown, lidOnly: boolean) {
	const code = lidOnly ? 'WA_AI_INVALID_OWN_LID' : 'WA_AI_INVALID_SENDER_JID'
	if (typeof value !== 'string') fail(code)
	const match = /^(\d{1,64})(?::(\d{1,5}))?@(lid|s\.whatsapp\.net)$/.exec(value)
	if (!match || (match[2] !== undefined && Number(match[2]) > 65535) || (lidOnly && match[3] !== 'lid')) {
		fail(code)
	}

	// The derivation binds the bare identity, never its linked-device number.
	return `${match[1]}@${match[3]}`
}

function expand(secret: Buffer, info: Buffer) {
	try {
		return Buffer.from(hkdfSync('sha256', secret, EMPTY_SALT, info, KEY_LENGTH))
	} catch {
		fail('WA_AI_CRYPTO_FAILED')
	}
}

/** First-stage secret; NOT a replacement for a direct-message messageSecret. */
export function deriveBotMessageSecret(messageSecret: Uint8Array) {
	const secret = bytes(messageSecret, 'WA_AI_INVALID_SECRET', KEY_LENGTH)
	try {
		return expand(secret, BOT_INFO)
	} finally {
		secret.fill(0)
	}
}

function payloadKey(secret: Uint8Array, id: string, sender: string, bot: string) {
	const botSecret = deriveBotMessageSecret(secret)
	try {
		// No delimiters or trailing use-case bytes are added at this stage.
		return expand(botSecret, Buffer.from(id + sender + bot, 'utf8'))
	} finally {
		botSecret.fill(0)
	}
}

function additionalData(id: string, sender: string) {
	return Buffer.concat([Buffer.from(id, 'utf8'), Buffer.from([0]), Buffer.from(sender, 'utf8')])
}

function freshIv() {
	try {
		return randomBytes(IV_LENGTH)
	} catch {
		fail('WA_AI_CRYPTO_FAILED')
	}
}

export type EncryptWasaPayloadInput = {
	messageId: string
	ownLid: string
	botJid: string
	rootSecret: Uint8Array
	plaintext: Uint8Array
	/** Synthetic vectors only; production calls draw a fresh nonce. */
	iv?: Uint8Array
}

export type DecryptBotMessagePayloadInput = {
	messageId: string
	targetSenderJid: string
	botJid: string
	messageSecret: Uint8Array
	encIv: Uint8Array
	encPayload: Uint8Array
}

/**
 * Encrypt only Muse's inner WASA payload. The caller must create the
 * SecretEncryptedMessage protobuf referencing the active root ID, and then
 * Signal-encrypt that protobuf for the bot. Own-device copies stay separate.
 *
 * Omit iv in production: each call draws a fresh 12-byte nonce. An explicit iv
 * exists for synthetic vectors only and MUST NOT be reused with the same key.
 */
export function encryptWasaPayload(input: EncryptWasaPayloadInput) {
	const args = optionsObject<EncryptWasaPayloadInput>(input)
	const id = messageId(args.messageId)
	const own = senderJid(args.ownLid, true)
	const bot = nativeBotJid(args.botJid)
	const iv = args.iv === undefined ? freshIv() : bytes(args.iv, 'WA_AI_INVALID_IV', IV_LENGTH)
	const plaintext = bytes(args.plaintext, 'WA_AI_INVALID_PLAINTEXT')
	let key: Buffer | undefined
	try {
		key = payloadKey(args.rootSecret, id, own, bot)
		const cipher = createCipheriv('aes-256-gcm', key, iv, {
			authTagLength: TAG_LENGTH
		})
		cipher.setAAD(additionalData(id, own))
		const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
		return {
			encIv: iv,
			encPayload: Buffer.concat([ciphertext, cipher.getAuthTag()])
		}
	} catch (error) {
		if (error instanceof WhatsAppAiCryptoError) throw error
		fail('WA_AI_CRYPTO_FAILED')
	} finally {
		key?.fill(0)
		plaintext.fill(0)
	}
}

/**
 * Authenticate one msmsg response candidate. messageId is the response or
 * chosen edit-target ID, not meta.target_id (which selects messageSecret).
 * Success returns raw Message protobuf bytes: no Signal unpadding is applied.
 */
export function decryptBotMessagePayload(input: DecryptBotMessagePayloadInput) {
	const args = optionsObject<DecryptBotMessagePayloadInput>(input)
	const id = messageId(args.messageId)
	const sender = senderJid(args.targetSenderJid, false)
	const bot = nativeBotJid(args.botJid)
	const iv = bytes(args.encIv, 'WA_AI_INVALID_IV', IV_LENGTH)
	const payload = bytes(args.encPayload, 'WA_AI_INVALID_PAYLOAD')
	if (payload.length < TAG_LENGTH) fail('WA_AI_INVALID_PAYLOAD')
	const key = payloadKey(args.messageSecret, id, sender, bot)
	try {
		const decipher = createDecipheriv('aes-256-gcm', key, iv, {
			authTagLength: TAG_LENGTH
		})
		decipher.setAAD(additionalData(id, bot))
		decipher.setAuthTag(payload.subarray(payload.length - TAG_LENGTH))
		const plaintext = decipher.update(payload.subarray(0, payload.length - TAG_LENGTH))
		try {
			return Buffer.concat([plaintext, decipher.final()])
		} finally {
			plaintext.fill(0)
		}
	} catch {
		// Do not attach the cipher error/cause, payload or identities to the error.
		fail('WA_AI_AUTH_FAILED')
	} finally {
		key.fill(0)
	}
}
