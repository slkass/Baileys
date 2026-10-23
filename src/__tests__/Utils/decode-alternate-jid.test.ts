import { getStanzaAlternateDecryptionJid } from '../../Utils/decode-wa-message'
import type { BinaryNode } from '../../WABinary'

const stanza = (attrs: Record<string, string>): BinaryNode => ({ tag: 'message', attrs })

describe('getStanzaAlternateDecryptionJid', () => {
	it('keeps the sending device when switching a LID sender to its PN', () => {
		expect(
			getStanzaAlternateDecryptionJid(
				stanza({ from: '123456789012345@lid', sender_pn: '5511999999999@s.whatsapp.net' }),
				'123456789012345:7@lid'
			)
		).toBe('5511999999999:7@s.whatsapp.net')
	})

	it('keeps the sending device when switching a PN group participant to its LID', () => {
		expect(
			getStanzaAlternateDecryptionJid(
				stanza({ from: '120363000000000000@g.us', participant_lid: '123456789012345@lid' }),
				'5511999999999:3@s.whatsapp.net'
			)
		).toBe('123456789012345:3@lid')
	})

	it('maps a primary device to the bare alternate', () => {
		expect(
			getStanzaAlternateDecryptionJid(stanza({ sender_lid: '123456789012345@lid' }), '5511999999999@s.whatsapp.net')
		).toBe('123456789012345@lid')
	})

	it('has no alternate without a pairing on the stanza', () => {
		expect(getStanzaAlternateDecryptionJid(stanza({}), '123456789012345:7@lid')).toBeUndefined()
	})

	it('never gives a bot an alternate', () => {
		expect(
			getStanzaAlternateDecryptionJid(stanza({ sender_lid: '123456789012345@lid' }), '13135550002@bot')
		).toBeUndefined()
	})

	it('skips hosted devices', () => {
		expect(
			getStanzaAlternateDecryptionJid(
				stanza({ sender_pn: '5511999999999@s.whatsapp.net' }),
				'123456789012345:99@hosted.lid'
			)
		).toBeUndefined()
	})
})
