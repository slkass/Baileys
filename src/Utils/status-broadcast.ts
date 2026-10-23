import { Boom } from '@hapi/boom'
import type { LIDMapping } from '../Types'
import { isHostedLidUser, isHostedPnUser, isLidUser, isPnUser, jidDecode, jidNormalizedUser } from '../WABinary'

type ResolveStatusJidListOptions = {
	statusJidList: string[]
	meLid?: string
	getLIDsForPNs: (pns: string[]) => Promise<LIDMapping[] | null>
}

const isDeviceJid = (jid: string) => typeof jidDecode(jid)?.device === 'number'

/**
 * Resolve status broadcast recipients to LID on LID-migrated accounts.
 * Legacy PN-only accounts keep their existing recipient addressing.
 *
 * Device-level JIDs are kept exactly as given: a caller that expands the
 * devices itself (media statuses hash that exact set into `phash`) has already
 * chosen the participants, so nothing is translated or added for it. Only
 * user-level PN recipients are mapped to LID, and our own LID is added only
 * when no device-level recipient was given.
 */
export async function resolveStatusJidList({
	statusJidList,
	meLid,
	getLIDsForPNs
}: ResolveStatusJidListOptions): Promise<string[]> {
	if (!meLid) {
		return [...new Set(statusJidList.map(jid => (isDeviceJid(jid) ? jid : jidNormalizedUser(jid))))]
	}

	const hasDeviceRecipients = statusJidList.some(isDeviceJid)
	const recipients = statusJidList.map(jid => (isDeviceJid(jid) ? jid : jidNormalizedUser(jid)))
	if (!hasDeviceRecipients) {
		recipients.push(jidNormalizedUser(meLid))
	}

	const pnRecipients = [
		...new Set(recipients.filter(jid => !isDeviceJid(jid) && (isPnUser(jid) || isHostedPnUser(jid))))
	]
	const mappings = pnRecipients.length ? (await getLIDsForPNs(pnRecipients)) || [] : []
	const lidByPn = new Map(mappings.map(({ pn, lid }) => [jidNormalizedUser(pn), jidNormalizedUser(lid)]))

	const resolved = recipients.map(jid => {
		if (isDeviceJid(jid) || isLidUser(jid) || isHostedLidUser(jid)) {
			return jid
		}

		if (isPnUser(jid) || isHostedPnUser(jid)) {
			const lid = lidByPn.get(jid)
			if (!lid) {
				throw new Boom(`Could not resolve LID for status recipient ${jid}`, { statusCode: 400 })
			}

			return lid
		}

		throw new Boom(`Invalid status recipient JID: ${jid}`, { statusCode: 400 })
	})

	return [...new Set(resolved)]
}
