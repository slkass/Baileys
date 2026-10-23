import { proto } from '../../../WAProto/index.js'
import type { MessageContentGenerationOptions } from '../../Types'
import type { ILogger } from '../../Utils/logger'
import { generateWAMessageContent, normalizeMessageContent } from '../../Utils/messages'

const logger = {
	level: 'silent',
	child: () => logger,
	trace: () => {},
	debug: () => {},
	info: () => {},
	warn: () => {},
	error: () => {},
	fatal: () => {}
} as unknown as ILogger

const options: MessageContentGenerationOptions = {
	logger,
	upload: async () => ({ mediaUrl: 'https://mmg.whatsapp.net/media', directPath: '/v/test' }),
	options: {}
}

describe('spoiler messages', () => {
	it('wraps text in spoilerMessage and flags the content', async () => {
		const message = await generateWAMessageContent({ text: 'ending', spoiler: true, mentions: ['1@s.whatsapp.net'] }, options)

		expect(message.extendedTextMessage).toBeFalsy()
		const inner = message.spoilerMessage?.message
		expect(inner?.extendedTextMessage?.text).toBe('ending')
		expect(inner?.extendedTextMessage?.contextInfo?.isSpoiler).toBe(true)
		expect(inner?.extendedTextMessage?.contextInfo?.mentionedJid).toEqual(['1@s.whatsapp.net'])
	})

	it('keeps a disappearing wrapper outermost', async () => {
		const message = await generateWAMessageContent({ text: 'ending', spoiler: true, ephemeral: true }, options)

		const inner = message.ephemeralMessage?.message?.spoilerMessage?.message
		expect(inner?.extendedTextMessage?.contextInfo?.isSpoiler).toBe(true)
	})

	it('survives a protobuf round trip and normalizes to the content', async () => {
		const message = await generateWAMessageContent({ text: 'ending', spoiler: true }, options)
		const decoded = proto.Message.decode(proto.Message.encode(message).finish())

		const content = normalizeMessageContent(decoded)
		expect(content?.extendedTextMessage?.text).toBe('ending')
		expect(content?.extendedTextMessage?.contextInfo?.isSpoiler).toBe(true)
	})

	it('leaves messages without the flag alone', async () => {
		const message = await generateWAMessageContent({ text: 'plain' }, options)

		expect(message.spoilerMessage).toBeFalsy()
		expect(message.extendedTextMessage?.contextInfo?.isSpoiler).toBeFalsy()
	})
})
