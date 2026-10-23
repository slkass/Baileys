/**
 * Independent direct-native-bot wire adapter. See whatsapp-ai-wire-contract.md.
 * No socket, Signal, store, receipt sending or account access occurs here.
 * Callers must privately persist/extract secrets before public projections.
 */
import { proto } from '../../WAProto/index.js'
import { decryptBotMessagePayload, encryptWasaPayload, WhatsAppAiCryptoError } from './whatsapp-ai-crypto.js'

export const MAX_WHATSAPP_AI_PROTO_BYTES = 16 * 1024 * 1024
const MUSE_JID = '1807055946647697@bot'
const MISSING_SECRET_NACK = 495
const INVALID_PROTOBUF_NACK = 491

export class WhatsAppAiMessageError extends Error {
	code: string
	nackReason?: number
	constructor(code: string, nackReason?: number) {
		super(`WhatsApp AI message: ${code}`)
		this.name = 'WhatsAppAiMessageError'
		this.code = code
		if (nackReason !== undefined) this.nackReason = nackReason
	}
}

function fail(code: string, nackReason?: number): never {
	throw new WhatsAppAiMessageError(code, nackReason)
}

function object(value: unknown): value is { [key: string]: any } {
	return !!value && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown, required: true, maxBytes?: number): string
function text(value: unknown, required?: boolean, maxBytes?: number): string | undefined
function text(value: unknown, required = false, maxBytes = 1024) {
	if (value === undefined || value === null || value === '') {
		if (required) throw new Error('invalid field')
		return undefined
	}

	if (
		typeof value !== 'string' ||
		Buffer.byteLength(value, 'utf8') > maxBytes ||
		/[\x00-\x1f\x7f]/u.test(value) ||
		Buffer.from(value, 'utf8').toString('utf8') !== value
	) {
		throw new Error('invalid field')
	}

	return value
}

function id(value: unknown) {
	const result = text(value, true, 256)
	if (/\s/u.test(result)) throw new Error('invalid field')
	return result
}

function botJid(value: unknown) {
	if (typeof value !== 'string' || !/^\d{1,64}@bot$/.test(value)) {
		throw new Error('invalid field')
	}

	return value
}

function senderJid(value: unknown, lidOnly = false) {
	if (typeof value !== 'string') throw new Error('invalid field')
	const match = /^(\d{1,64})(?::(\d{1,5}))?@(lid|s\.whatsapp\.net)$/.exec(value)
	if (!match || (match[2] !== undefined && Number(match[2]) > 65535) || (lidOnly && match[3] !== 'lid')) {
		throw new Error('invalid field')
	}

	return `${match[1]}@${match[3]}`
}

function uniqueChild(node: any, tag: string, required: true): any
function uniqueChild(node: any, tag: string, required?: boolean): any | undefined
function uniqueChild(node: any, tag: string, required = false) {
	const matches = node.content.filter((child: any) => child?.tag === tag)
	if (matches.length > 1 || (required && matches.length !== 1)) {
		throw new Error('invalid field')
	}

	if (matches[0] && !object(matches[0].attrs)) throw new Error('invalid field')
	return matches[0]
}

function privateBytes<T>(value: T) {
	if (!(value instanceof Uint8Array) || value.byteLength === 0 || value.byteLength > MAX_WHATSAPP_AI_PROTO_BYTES) {
		throw new Error('invalid field')
	}

	return value
}

export type WhatsAppAiBotMessageMetadata = {
	targetId: string
	targetSenderJid: string
	targetChatJid: string
	threadMessageId?: string
	threadMessageSenderJid?: string
	deprecatedLidSession?: boolean
	editType?: string
	editTargetId?: string
	/** int64-like timestamp text; never rounded through Number. */
	editSenderTimestampMs?: string
	clientThreadId?: string
	secretEnvelopeVersion?: number
}

function readDirectBotEnvelope(node: any, context: any) {
	if (
		!object(node) ||
		node.tag !== 'message' ||
		!object(node.attrs) ||
		!Array.isArray(node.content) ||
		!object(context)
	) {
		throw new Error('invalid field')
	}

	const messageId = id(node.attrs.id)
	const sender = botJid(node.attrs.from)
	// Direct bot-origin messages do not use the own-device recipient route.
	if (node.attrs.recipient) throw new Error('invalid field')
	const enc = uniqueChild(node, 'enc', true)
	if (enc.attrs.type !== 'msmsg' || enc.attrs.v !== '2') {
		throw new Error('invalid field')
	}

	privateBytes(enc.content)
	const meta = uniqueChild(node, 'meta')?.attrs || {}
	const bot = uniqueChild(node, 'bot')?.attrs || {}
	const targetId = id(meta.target_id)
	const targetChat = text(meta.target_chat_jid) || sender
	// Inline/group bot support must be separately implemented, not inferred.
	if (targetChat !== sender || (context.chatJid && context.chatJid !== sender)) {
		fail('WA_AI_MSMSG_UNSUPPORTED_CHAT', MISSING_SECRET_NACK)
	}

	const targetSender = meta.target_sender_jid ? senderJid(meta.target_sender_jid) : senderJid(context.ownLid, true)
	const editType = text(bot.edit)
	if (editType && !['first', 'inner', 'last', 'full'].includes(editType)) {
		fail('WA_AI_MSMSG_UNSUPPORTED_EDIT', MISSING_SECRET_NACK)
	}

	const hasEditTarget = ['inner', 'last', 'full'].includes(editType!)
	const editTargetId = hasEditTarget && bot.edit_target_id ? id(bot.edit_target_id) : undefined
	const editSenderTimestampMs = hasEditTarget ? text(bot.sender_timestamp_ms, false, 20) : undefined
	if (editSenderTimestampMs) {
		if (!/^[+-]?\d+$/.test(editSenderTimestampMs)) throw new Error('invalid field')
		const timestamp = BigInt(editSenderTimestampMs)
		if (timestamp < -(1n << 63n) || timestamp > (1n << 63n) - 1n) {
			throw new Error('invalid field')
		}
	}

	const deprecated = text(meta.deprecated_lid_session)
	// Match the reference's strconv.ParseBool string values.
	const trueValues = ['1', 't', 'T', 'true', 'TRUE', 'True']
	const falseValues = ['0', 'f', 'F', 'false', 'FALSE', 'False']
	if (deprecated && !trueValues.includes(deprecated) && !falseValues.includes(deprecated)) {
		throw new Error('invalid field')
	}

	const metadata: WhatsAppAiBotMessageMetadata = {
		targetId,
		targetSenderJid: targetSender,
		targetChatJid: targetChat,
		threadMessageId: text(meta.thread_msg_id),
		threadMessageSenderJid: text(meta.thread_msg_sender_jid),
		deprecatedLidSession: deprecated === undefined ? undefined : trueValues.includes(deprecated),
		editType,
		editTargetId,
		// Preserve int64-like timestamp text; never round through Number.
		editSenderTimestampMs,
		clientThreadId: text(bot.client_thread_id)
	}
	const receiptAttrs: { id: string; to: string; participant?: string } = { id: messageId, to: sender }
	const participant = text(node.attrs.participant)
	if (participant) receiptAttrs.participant = participant
	return {
		encContent: Buffer.from(enc.content),
		messageId,
		senderJid: sender,
		chatJid: targetChat,
		metadata,
		receiptAttrs
	}
}

export type DecodeBotMessageContext = { ownLid?: string; chatJid?: string }

export type DecodeBotMessageCallbacks = {
	resolveTargetSecret: (target: {
		chatJid: string
		senderJid: string
		messageId: string
	}) => Promise<Uint8Array | null | undefined> | Uint8Array | null | undefined
}

/**
 * Decode a direct native-bot <message><enc type="msmsg" v="2">.
 * context: { ownLid, chatJid? }. ownLid is required only if target_sender_jid
 * is absent. No own-PN fallback is guessed for native bots.
 * callbacks.resolveTargetSecret({ chatJid, senderJid, messageId }) -> bytes|null
 * must resolve account-scoped message/root namespaces and reject collisions.
 *
 * Returns plaintext Message plus explicit routing/metadata, never sends an ACK.
 * Caller must reject/revalidate stale account/session results after awaiting.
 * Private fields in Message are NOT automatically safe for public events.
 */
export async function decodeBotMessage(
	node: unknown,
	context: DecodeBotMessageContext,
	callbacks: DecodeBotMessageCallbacks
) {
	try {
		const envelope = readDirectBotEnvelope(node, context)
		if (typeof callbacks?.resolveTargetSecret !== 'function') {
			fail('WA_AI_SECRET_LOOKUP_UNAVAILABLE', MISSING_SECRET_NACK)
		}

		let secret
		try {
			secret = await callbacks.resolveTargetSecret({
				chatJid: envelope.chatJid,
				senderJid: envelope.metadata.targetSenderJid,
				messageId: envelope.metadata.targetId
			})
		} catch {
			fail('WA_AI_SECRET_LOOKUP_FAILED', MISSING_SECRET_NACK)
		}

		if (secret === null || secret === undefined) {
			fail('WA_AI_MESSAGE_SECRET_MISSING', MISSING_SECRET_NACK)
		}

		let secretMessage
		try {
			secretMessage = proto.MessageSecretMessage.decode(envelope.encContent)
		} catch {
			fail('WA_AI_MSMSG_INVALID_WRAPPER', MISSING_SECRET_NACK)
		}

		// The fixed reference does not validate this protobuf version value.
		envelope.metadata.secretEnvelopeVersion = secretMessage.version ?? undefined
		const edit = envelope.metadata
		const preferred =
			(edit.editType === 'inner' || edit.editType === 'last') && edit.editTargetId
				? edit.editTargetId
				: envelope.messageId
		const candidates = preferred === envelope.messageId ? [preferred] : [preferred, envelope.messageId]
		let plaintext: Buffer | undefined
		let decryptionMessageId: string | undefined
		for (const candidate of candidates) {
			try {
				plaintext = decryptBotMessagePayload({
					messageSecret: secret,
					messageId: candidate,
					targetSenderJid: edit.targetSenderJid,
					botJid: envelope.senderJid,
					encIv: secretMessage.encIv!,
					encPayload: secretMessage.encPayload!
				})
				decryptionMessageId = candidate
				break
			} catch (error) {
				if (!(error instanceof WhatsAppAiCryptoError) || error.code !== 'WA_AI_AUTH_FAILED') {
					fail('WA_AI_MSMSG_INVALID_CRYPTO_INPUT', MISSING_SECRET_NACK)
				}
			}
		}

		if (!plaintext) fail('WA_AI_MSMSG_AUTH_FAILED', MISSING_SECRET_NACK)
		let message
		try {
			privateBytes(plaintext)
			message = proto.Message.decode(plaintext)
			if (!Object.keys(message).length) {
				throw new Error('invalid field')
			}
		} catch {
			plaintext.fill(0)
			fail('WA_AI_MSMSG_INVALID_MESSAGE', INVALID_PROTOBUF_NACK)
		}

		// No Signal unpadding: decrypted bytes are already the Message protobuf.
		return {
			message,
			chatJid: envelope.chatJid,
			senderJid: envelope.senderJid,
			messageId: envelope.messageId,
			metadata: envelope.metadata,
			decryptionMessageId,
			receiptAttrs: envelope.receiptAttrs
		}
	} catch (error) {
		if (error instanceof WhatsAppAiMessageError) throw error
		fail('WA_AI_MSMSG_INVALID_ENVELOPE', MISSING_SECRET_NACK)
	}
}

function cloneMessage(message: unknown) {
	if (!object(message)) {
		throw new Error('invalid field')
	}

	// Baileys' generated codecs omit protobufjs verify(); decoding the encoded
	// clone validates structural wire framing without relying on that API.
	return proto.Message.decode(privateBytes(proto.Message.encode(message).finish()))
}

export type PrepareWasaMessageContext = {
	botJid: string
	messageId: string
	ownLid: string
	/** Reserved for synthetic tests; production callers MUST omit it. */
	iv?: Uint8Array
}

export type PrepareWasaMessageCallbacks = {
	getActiveWasaRoot: (
		botJid: string
	) =>
		| Promise<{ id: string; rootSecret: Uint8Array } | null | undefined>
		| { id: string; rootSecret: Uint8Array }
		| null
		| undefined
}

/**
 * Return the Message for Muse's BOT recipient only. Encode + Signal-encrypt it
 * with existing transport code. Own-device DSM MUST still use originalMessage.
 * callbacks.getActiveWasaRoot(botJid) -> { id, rootSecret } | null.
 * context.iv is reserved for synthetic tests; production callers MUST omit it.
 */
export async function prepareWasaMessage(
	originalMessage: proto.IMessage,
	context: PrepareWasaMessageContext,
	callbacks: PrepareWasaMessageCallbacks
) {
	try {
		if (!object(context)) {
			fail('WA_AI_WASA_UNSUPPORTED_BOT')
		}

		const targetBot = botJid(context.botJid)
		if (targetBot !== MUSE_JID) fail('WA_AI_WASA_UNSUPPORTED_BOT')
		const messageId = id(context.messageId)
		const message = cloneMessage(originalMessage)
		if (message.protocolMessage?.type === proto.Message.ProtocolMessage.Type.REQUEST_WELCOME_MESSAGE) {
			return message
		}

		const ownLid = senderJid(context.ownLid, true)
		// Snapshot optional synthetic nonce before awaiting a root callback.
		if (context.iv !== undefined && (!(context.iv instanceof Uint8Array) || context.iv.byteLength !== 12)) {
			fail('WA_AI_WASA_CRYPTO_FAILED')
		}

		const iv = context.iv === undefined ? undefined : Buffer.from(context.iv)
		if (
			!(message.messageContextInfo?.messageSecret instanceof Uint8Array) ||
			message.messageContextInfo.messageSecret.length !== 32
		) {
			fail('WA_AI_WASA_MESSAGE_SECRET_REQUIRED')
		}

		if (typeof callbacks?.getActiveWasaRoot !== 'function') {
			fail('WA_AI_WASA_ROOT_LOOKUP_UNAVAILABLE')
		}

		let root
		try {
			root = await callbacks.getActiveWasaRoot(targetBot)
		} catch {
			fail('WA_AI_WASA_ROOT_LOOKUP_FAILED')
		}

		if (!root) fail('WA_AI_WASA_ROOT_MISSING')
		const rootId = id(root.id)
		const document = message.documentWithCaptionMessage?.message?.documentMessage
		if (document) {
			message.documentMessage = document
			delete message.documentWithCaptionMessage
		}

		message.messageContextInfo.botMetadata ||= {}
		message.messageContextInfo.botMetadata.capabilityMetadata = {}
		const plaintext = privateBytes(proto.Message.encode(message).finish())
		let encrypted
		try {
			encrypted = encryptWasaPayload({
				rootSecret: root.rootSecret,
				messageId,
				ownLid,
				botJid: targetBot,
				plaintext,
				iv
			})
		} catch {
			fail('WA_AI_WASA_CRYPTO_FAILED')
		} finally {
			plaintext.fill(0)
		}

		// root ID belongs in targetMessageKey.id, NOT remoteKeyId. No secretEncType.
		return proto.Message.create({
			secretEncryptedMessage: {
				targetMessageKey: {
					remoteJid: targetBot,
					fromMe: true,
					id: rootId
				},
				encPayload: encrypted.encPayload,
				encIv: encrypted.encIv
			}
		})
	} catch (error) {
		if (error instanceof WhatsAppAiMessageError) throw error
		fail('WA_AI_WASA_INVALID_INPUT')
	}
}
