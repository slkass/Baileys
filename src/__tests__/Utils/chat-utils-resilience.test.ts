import { jest } from '@jest/globals'
import { randomBytes } from 'crypto'
import { proto } from '../../../WAProto/index.js'
import type { LTHashState, WAPatchName } from '../../Types'
import { decodeSyncdMutations, decodeSyncdSnapshot, encodeSyncdPatch, newLTHashState } from '../../Utils/chat-utils'

/**
 * Resilience tests for app-state-sync decode paths.
 *
 * Covers:
 *  - Without MAC validation, decodeSyncdMutations skips undecryptable records
 *    instead of aborting (AES decrypt failure) and keeps the good ones.
 *  - With MAC validation, any record or aggregate LTHash MAC failure fails
 *    closed: a partially authenticated state is never returned.
 */

const NAME: WAPatchName = 'regular'
const MY_KEY_ID = Buffer.from(randomBytes(16)).toString('base64')

// 32-byte app-state-sync key — fed to expandAppStateKeys via mutationKeys().
const APP_STATE_KEY: proto.Message.IAppStateSyncKeyData = {
	keyData: randomBytes(32),
	fingerprint: { rawId: 1, currentIndex: 0, deviceIndexes: [0] },
	timestamp: Date.now()
}

const getAppStateSyncKey = async (keyId: string) => {
	if (keyId === MY_KEY_ID) return APP_STATE_KEY
	return null
}

/** Produce one valid encoded record by round-tripping through encodeSyncdPatch. */
const encodeValidRecord = async (state: LTHashState) => {
	const { patch, state: newState } = await encodeSyncdPatch(
		{
			type: NAME,
			index: ['conversation', `jid-${Math.random()}`, 'archive'],
			syncAction: { archiveChatAction: { archived: true } },
			apiVersion: 0,
			operation: proto.SyncdMutation.SyncdOperation.SET
		},
		MY_KEY_ID,
		state,
		getAppStateSyncKey
	)
	const firstMutation = patch.mutations![0]!
	return { record: firstMutation.record!, newState, patch }
}

/** Build a collector for the onMutation callback so tests can assert on processed records. */
const collector = () => {
	const seen: unknown[] = []
	const onMutation = (m: { syncAction: unknown; index: unknown }) => {
		seen.push(m.index)
	}

	return { seen, onMutation }
}

describe('decodeSyncdMutations resilience', () => {
	it('rejects a record whose content HMAC does not verify', async () => {
		const initial = newLTHashState()
		const { record } = await encodeValidRecord(initial)

		// Flip the trailing HMAC so Buffer.compare(contentHmac, ogValueMac) !== 0.
		const blob = Buffer.from(record.value!.blob!)
		blob[blob.length - 1] = (blob[blob.length - 1]! ^ 0xff) & 0xff
		const tampered: proto.ISyncdRecord = {
			...record,
			value: { blob }
		}
		const { seen, onMutation } = collector()

		await expect(decodeSyncdMutations([tampered], initial, getAppStateSyncKey, onMutation, true)).rejects.toThrow(
			'AI_APP_STATE_INVALID_VALUE_MAC'
		)
		expect(seen.length).toBe(0)
	})

	it('skips a record whose AES decrypt fails (no throw)', async () => {
		// Hand-craft a record whose HMAC verifies (validateMacs=false path) but
		// whose ciphertext is garbage. We pass validateMacs=false so the HMAC
		// short-circuit doesn't fire first.
		const initial = newLTHashState()
		const keyId = Buffer.from(MY_KEY_ID, 'base64')
		// Provide a non-AES-block-aligned ciphertext so Decipheriv.final() throws "bad decrypt".
		const encContent = randomBytes(17)
		const fakeValueMac = randomBytes(32)
		const record: proto.ISyncdRecord = {
			keyId: { id: keyId },
			value: { blob: Buffer.concat([encContent, fakeValueMac]) },
			index: { blob: randomBytes(32) }
		}
		const { seen, onMutation } = collector()

		const result = await decodeSyncdMutations([record], initial, getAppStateSyncKey, onMutation, false)

		expect(result).toBeDefined()
		expect(seen.length).toBe(0)
	})

	it('processes good records alongside an undecryptable one without MAC validation', async () => {
		const initial = newLTHashState()
		const { record: good1, newState: s1 } = await encodeValidRecord(initial)
		const { record: good2 } = await encodeValidRecord(s1)

		// "Bad" record uses the right key but a non-block-aligned ciphertext, so it
		// exercises the record-level corruption skip path (NOT missing-key, which propagates).
		const bad: proto.ISyncdRecord = {
			keyId: good1.keyId,
			value: { blob: Buffer.concat([randomBytes(17), randomBytes(32)]) },
			index: { blob: randomBytes(32) }
		}
		const { seen, onMutation } = collector()

		const result = await decodeSyncdMutations([good1, bad, good2], initial, getAppStateSyncKey, onMutation, false)

		expect(result).toBeDefined()
		// Both valid records should have been emitted via onMutation.
		expect(seen.length).toBe(2)
	})

	it('rejects the whole batch when one record fails MAC validation', async () => {
		const initial = newLTHashState()
		const { record: good1, newState: s1 } = await encodeValidRecord(initial)
		const { record: good2 } = await encodeValidRecord(s1)

		const tamperedBlob = Buffer.from(good1.value!.blob!)
		tamperedBlob[tamperedBlob.length - 1] = (tamperedBlob[tamperedBlob.length - 1]! ^ 0xff) & 0xff
		const bad: proto.ISyncdRecord = {
			keyId: good1.keyId,
			value: { blob: tamperedBlob },
			index: { blob: randomBytes(32) }
		}
		const { onMutation } = collector()

		await expect(
			decodeSyncdMutations([good1, bad, good2], initial, getAppStateSyncKey, onMutation, true)
		).rejects.toThrow('AI_APP_STATE_INVALID_VALUE_MAC')
	})
})

describe('decodeSyncdSnapshot resilience', () => {
	it('fails closed when the aggregate LTHash MAC verify fails', async () => {
		// Encode a valid record so we have a realistic snapshot shape, then
		// deliberately corrupt snapshot.mac so the aggregate LTHash verify fails.
		// The caller restarts from a fresh snapshot instead of keeping this state.
		const initial = newLTHashState()
		const { record, patch } = await encodeValidRecord(initial)

		const corruptedMac = Buffer.from(patch.snapshotMac!)
		corruptedMac[0] = (corruptedMac[0]! ^ 0xff) & 0xff

		const keyIdBytes = Buffer.from(MY_KEY_ID, 'base64')
		const snapshot: proto.ISyncdSnapshot = {
			version: { version: 1 },
			mac: corruptedMac,
			keyId: { id: keyIdBytes },
			records: [record]
		}

		const warn = jest.fn()
		const logger = { warn, debug: jest.fn(), trace: jest.fn(), info: jest.fn(), error: jest.fn() }

		await expect(
			decodeSyncdSnapshot(
				NAME,
				snapshot,
				getAppStateSyncKey,
				undefined,
				true,
				logger as unknown as Parameters<typeof decodeSyncdSnapshot>[5]
			)
		).rejects.toThrow('AI_APP_STATE_INVALID_SNAPSHOT_MAC')
		expect(warn).not.toHaveBeenCalled()
	})
})
