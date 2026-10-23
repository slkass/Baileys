#!/usr/bin/env node
// Regenerate WAProto/index.js and index.d.ts with the code generator that
// produced the published 7.0.0-rc14 statics (protobufjs 7.5.4 +
// protobufjs-cli 1.1.3, pinned in ./pinned-toolchain). The repository's own
// devDependency (7.5.6) emits different code, so `yarn gen:protobuf` would not
// reproduce what this branch ships.
//
// Setup once: npm ci --prefix WAProto/pinned-toolchain --ignore-scripts
// Run:        node WAProto/generate-pinned.mjs
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = dirname(fileURLToPath(import.meta.url))
const tools = join(dir, 'pinned-toolchain', 'node_modules')
for (const [name, version] of [
	['protobufjs', '7.5.4'],
	['protobufjs-cli', '1.1.3']
]) {
	const found = JSON.parse(readFileSync(join(tools, name, 'package.json'), 'utf8')).version
	if (found !== version) throw new Error(`${name} ${found} is not the pinned ${version}`)
}

const cli = join(tools, 'protobufjs-cli', 'bin')
const run = (...args) => execFileSync(process.execPath, args, { cwd: dir, stdio: 'inherit' })
const pbjs = [join(cli, 'pbjs'), '-t', 'static-module', '--no-beautify', '-w', 'es6', '--no-bundle', '--no-delimited', '--no-verify']

run(...pbjs, '--no-comments', '-o', 'index.js', 'WAProto.proto')
run(...pbjs, '-o', 'annotated.js', 'WAProto.proto')
run(join(cli, 'pbts'), '--no-comments', '-o', 'index.d.ts', 'annotated.js')
rmSync(join(dir, 'annotated.js'))
run('fix-imports.js')

// The published statics keep the proto3-optional comment and omit the
// virtual oneof members from the declarations; match them byte for byte.
const js = readFileSync(join(dir, 'index.js'), 'utf8').replace(
	/^( +)(Object\.defineProperty\([^\n]+prototype, "_[^"]+", \{)$/gm,
	'$1// Virtual OneOf for proto3 optional field\n$1$2'
)
writeFileSync(join(dir, 'index.js'), js)
const types = readFileSync(join(dir, 'index.d.ts'), 'utf8').replace(/^ +public _\w+\?: "\w+";\n/gm, '')
writeFileSync(join(dir, 'index.d.ts'), types)
