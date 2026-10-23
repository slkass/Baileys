export type ContactSnapshotResult = Readonly<{
	pnJid: string
	found: boolean
	savedName: string | null
	names?: Readonly<{ fullName?: string; firstName?: string }>
}>

type ContactNames = { fullName?: string; firstName?: string }

/** A single-contact, private scalar projection. No public events or callbacks.
 * The caller only exposes result() after complete snapshot/patch MAC validation,
 * anti-rollback checks, every hasMore page and the enclosing state transaction.
 */
export class ContactSnapshotProjection {
	private pnJid: string
	private lidJid: string | undefined
	private invalid: boolean
	private records: Map<string, Readonly<ContactNames>>
	private updating: boolean
	constructor(pnJid: string, lidJid?: string) {
		if (typeof pnJid !== 'string' || !/^[1-9]\d{6,14}@s\.whatsapp\.net$/.test(pnJid))
			throw new Error('CONTACT_SNAPSHOT_INVALID_TARGET')
		if (lidJid !== undefined && (typeof lidJid !== 'string' || !/^[1-9]\d{4,19}@lid$/.test(lidJid)))
			throw new Error('CONTACT_SNAPSHOT_INVALID_TARGET')
		this.pnJid = pnJid
		this.lidJid = lidJid
		this.invalid = false
		this.records = new Map()
		this.updating = false
	}
	clone(): ContactSnapshotProjection {
		const copy = new ContactSnapshotProjection(this.pnJid, this.lidJid)
		copy.invalid = this.invalid
		copy.records = new Map(this.records)
		copy.updating = true
		return copy
	}
	collect(mutation: unknown): void {
		const index = (mutation as any)?.index
		const action = (mutation as any)?.syncAction?.value?.contactAction
		if (this.invalid) return
		if (!Array.isArray(index)) return
		const key = JSON.stringify(index)
		// No verified LID mapping means an unmapped LID row might be this
		// contact. Treat it as unknown, never permission to add/rename.
		if (
			index[0] === 'contact' &&
			typeof index[1] === 'string' &&
			index[1].endsWith('@lid') &&
			!this.lidJid &&
			!action?.pnJid &&
			!this.records.has(key)
		) {
			this.invalid = true
			return
		}

		const matches =
			index[1] === this.pnJid ||
			(this.lidJid !== undefined && index[1] === this.lidJid) ||
			action?.pnJid === this.pnJid ||
			this.records.has(key)
		if (index[0] !== 'contact') {
			if (matches && action) this.invalid = true
			return
		}

		if (!matches) return
		if (
			index.length !== 2 ||
			typeof index[1] !== 'string' ||
			!/^[1-9]\d{4,19}@(s\.whatsapp\.net|lid)$/.test(index[1]) ||
			(index[1].endsWith('@s.whatsapp.net') && index[1] !== this.pnJid) ||
			(action?.pnJid && action.pnJid !== this.pnJid)
		) {
			this.invalid = true
			return
		}

		if ((mutation as any).operation === 1) {
			this.records.delete(key)
			return
		}

		if ((mutation as any).operation !== 0 || !action || (!this.updating && this.records.has(key))) {
			this.invalid = true
			return
		}

		const names: ContactNames = {}
		for (const field of ['fullName', 'firstName'] as const) {
			if (!Object.prototype.hasOwnProperty.call(action, field) || action[field] === null || action[field] === undefined)
				continue
			const value = action[field]
			if (typeof value !== 'string' || value.length > 512 || !value.isWellFormed() || /[\p{C}\r\n]/u.test(value)) {
				this.invalid = true
				return
			}

			names[field] = value
		}

		this.records.set(key, Object.freeze(names))
		if (this.records.size > 8) this.invalid = true
	}
	result(): ContactSnapshotResult | null {
		if (this.invalid) return null
		if (!this.records.size) return Object.freeze({ pnJid: this.pnJid, found: false, savedName: null })
		const records = [...this.records.values()]
		const names = records[0]!
		// Conflicting authenticated PN/LID entries are not permission to rename.
		if (records.some(record => JSON.stringify(record) !== JSON.stringify(names)))
			return Object.freeze({ pnJid: this.pnJid, found: true, savedName: null })
		const savedName = names.fullName?.trim() || names.firstName?.trim() || null
		return Object.freeze({ pnJid: this.pnJid, found: true, savedName, names: Object.freeze({ ...names }) })
	}
}
