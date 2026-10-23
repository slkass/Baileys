/** Private app-state adapter. No socket, persistence, logging or public events.
 * Call only after the entire snapshot / individual patch passes strict MACs.
 * applyWasaRootMutation must resolve ONLY after its encrypted durable transaction.
 */
export class WhatsAppAiStateError extends Error {
	code: string
	constructor(code: string) {
		super(code)
		this.name = 'WhatsAppAiStateError'
		this.code = code
	}
}
const fail = (code: string): never => {
	throw new WhatsAppAiStateError(code)
}

const has = (value: unknown, key: string) =>
	value !== null && value !== undefined && Object.prototype.hasOwnProperty.call(value, key)

const exactInteger = (value: any, min: bigint, max: bigint) => {
	let integer!: bigint
	if (typeof value === 'bigint') integer = value
	else if (typeof value === 'number' && Number.isSafeInteger(value)) integer = BigInt(value)
	else if (typeof value === 'string' && /^(?:0|-?[1-9][0-9]*)$/.test(value)) integer = BigInt(value)
	else if (
		value &&
		typeof value === 'object' &&
		Number.isInteger(value.low) &&
		Number.isInteger(value.high) &&
		value.low >= -2147483648 &&
		value.low <= 2147483647 &&
		value.high >= -2147483648 &&
		value.high <= 2147483647 &&
		typeof value.unsigned === 'boolean'
	) {
		const bits = (BigInt(value.high >>> 0) << 32n) | BigInt(value.low >>> 0)
		integer = value.unsigned ? bits : BigInt.asIntN(64, bits)
	} else fail('AI_WASA_INVALID_INTEGER')
	if (integer < min || integer > max) fail('AI_WASA_INVALID_INTEGER')
	return integer.toString()
}

// rc13's MAC encoder uses writeUint32BE(version, 4). Do not silently round a
// protobuf uint64 or claim support beyond that underlying implementation.
export const assertWasaAppStateVersion = (value: unknown) => exactInteger(value, 0n, 4294967295n)
export const isWasaRootMutation = (mutation: any) =>
	mutation?.index?.[0] === 'wasa_root_secret' ||
	(mutation?.syncAction?.value?.wasaRootSecretAction !== null &&
		mutation?.syncAction?.value?.wasaRootSecretAction !== undefined)
export const assertWasaAppStateConfiguration = (config: any) => {
	if (
		config?.whatsappAi &&
		(config.appStateMacVerification?.snapshot !== true || config.appStateMacVerification?.patch !== true)
	)
		fail('AI_WASA_MAC_VERIFICATION_REQUIRED')
}

export type WasaRootSecretEntry = {
	id: string
	rootSecret: Buffer
	epoch: string
	status: 'ACTIVE' | 'INACTIVE'
}

export type WasaRootMutation = {
	botJid: string
	ownLid: string
	entries: WasaRootSecretEntry[]
	appStateCollection: string
	appStateVersion: string
}

export type ApplyAuthenticatedWasaRootMutationsInput = {
	mutationMap: { [key: string]: any }
	collection: string
	version: unknown
	ownLid: unknown
	macVerification?: { snapshot?: boolean; patch?: boolean }
	applyWasaRootMutation?: (mutation: WasaRootMutation) => Promise<void> | void
}

/** Returns only public-safe generic mutations. Root actions never reach
 * processSyncAction, including REMOVE (not an instruction to clear roots).
 * Validates the entire root batch before any callback. Separate callbacks are
 * durable per bot, not a cross-bot transaction. Replays require repository
 * collection/version/digest gating; stale versions must never roll roots back.
 */
export const applyAuthenticatedWasaRootMutations = async ({
	mutationMap,
	collection,
	version,
	ownLid,
	macVerification,
	applyWasaRootMutation
}: ApplyAuthenticatedWasaRootMutationsInput) => {
	const publicMutations: { [key: string]: any } = {}
	const privateMutations: any[] = []
	for (const [key, mutation] of Object.entries(mutationMap)) {
		if (!isWasaRootMutation(mutation)) publicMutations[key] = mutation
		else privateMutations.push(mutation)
	}

	if (!privateMutations.length) return publicMutations
	if (macVerification?.snapshot !== true || macVerification?.patch !== true) fail('AI_WASA_MAC_VERIFICATION_REQUIRED')
	const appStateVersion = assertWasaAppStateVersion(version)
	if (!['critical_block', 'critical_unblock_low', 'regular', 'regular_low', 'regular_high'].includes(collection))
		fail('AI_WASA_INVALID_COLLECTION')
	const mutations: WasaRootMutation[] = []
	try {
		for (const mutation of privateMutations) {
			if (mutation.operation === 1) continue // authenticated REMOVE: ignore, never deactivate
			if (mutation.operation !== 0) fail('AI_WASA_INVALID_OPERATION')
			const { index } = mutation
			const action = mutation.syncAction?.value?.wasaRootSecretAction
			if (
				!Array.isArray(index) ||
				index.length < 2 ||
				index[0] !== 'wasa_root_secret' ||
				typeof index[1] !== 'string' ||
				!/^\d{1,32}@bot$/.test(index[1]) ||
				!action ||
				!Array.isArray(action.secrets) ||
				action.secrets.length > 256
			)
				fail('AI_WASA_INVALID_ROOT_ACTION')
			if (typeof ownLid !== 'string' || !/^\d{1,32}(?::\d{1,5})?@lid$/.test(ownLid)) fail('AI_WASA_OWN_LID_REQUIRED')
			const ids = new Set<string>()
			const entries: WasaRootSecretEntry[] = []
			// Register first so all copied secrets are cleared even on validation failure.
			const input: WasaRootMutation = {
				botJid: index[1],
				ownLid: (ownLid as string).replace(/:\d+@lid$/, '@lid'),
				entries,
				appStateCollection: collection,
				appStateVersion
			}
			mutations.push(input)
			for (const entry of action.secrets) {
				if (
					!entry ||
					typeof entry.id !== 'string' ||
					!entry.id ||
					Buffer.byteLength(entry.id) > 256 ||
					/[\s\u0000-\u001f\u007f]/u.test(entry.id) ||
					!entry.id.isWellFormed() ||
					ids.has(entry.id) ||
					!(entry.rootSecret instanceof Uint8Array) ||
					entry.rootSecret.length !== 32 ||
					!has(entry, 'epoch') ||
					!has(entry, 'status') ||
					(entry.status !== 0 && entry.status !== 1)
				)
					fail('AI_WASA_INVALID_ROOT_ENTRY')
				const epoch = exactInteger(entry.epoch, -9223372036854775808n, 9223372036854775807n)
				ids.add(entry.id)
				entries.push({
					id: entry.id,
					rootSecret: Buffer.from(entry.rootSecret),
					epoch,
					status: entry.status === 1 ? 'ACTIVE' : 'INACTIVE'
				})
			}
		}

		if (mutations.length && typeof applyWasaRootMutation !== 'function') fail('AI_WASA_STORAGE_REQUIRED')
		for (const mutation of mutations) {
			try {
				await applyWasaRootMutation!(mutation)
			} catch {
				fail('AI_WASA_DURABLE_APPLY_FAILED')
			} // no private values or callback cause to logger
		}

		return publicMutations
	} finally {
		for (const mutation of mutations) for (const entry of mutation.entries) entry.rootSecret.fill(0)
	}
}
