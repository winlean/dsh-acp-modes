import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createFileMentionResolver,
  FileLinkRewriter,
  fileUrlToLocalPath,
  rewriteFileLinks,
} from '../file-links.js'

test('rewrites file:// Markdown links from ACP replies into local paths', () => {
  const input = '1. `e4af4b692` — `build: add rules` (2 files)\n'
    + '- [SpeechProviders.kt](file:///Users/zxhhyj/Projects/hanna/app-hanna/src/main/java/com/teyes/hanna/platform/audio/speech/SpeechProviders.kt)'
  assert.equal(rewriteFileLinks(input),
    '1. `e4af4b692` — `build: add rules` (2 files)\n'
    + '- [SpeechProviders.kt](/Users/zxhhyj/Projects/hanna/app-hanna/src/main/java/com/teyes/hanna/platform/audio/speech/SpeechProviders.kt)')
})

test('keeps spaces, fragments, titles, images and autolinks valid for DSH', () => {
  assert.equal(rewriteFileLinks('[File](file:///Users/a%20b/file.kt#L24-L30)'), '[File](/Users/a%20b/file.kt#L24-L30)')
  assert.equal(rewriteFileLinks('[File](file:///Users/a b/file.kt)'), '[File](/Users/a%20b/file.kt)')
  assert.equal(
    rewriteFileLinks('[File](<file:///Users/a b/file.kt>)'),
    '[File](</Users/a%20b/file.kt>)',
  )
  assert.equal(
    rewriteFileLinks('[File](file:///Users/a b/file.kt "Title")'),
    '[File](/Users/a%20b/file.kt "Title")',
  )
  assert.equal(rewriteFileLinks('[File](file:///Users/a(1)/file.kt)'), '[File](/Users/a%281%29/file.kt)')
  assert.equal(rewriteFileLinks('![Image](file:///Users/a/image.png)'), '![Image](/Users/a/image.png)')
  assert.equal(rewriteFileLinks('<file:///Users/a/file.kt>'), '[file:///Users/a/file.kt](/Users/a/file.kt)')
  assert.equal(rewriteFileLinks('<file:///Users/a/file.kt#L2>'), '[file:///Users/a/file.kt#L2](/Users/a/file.kt#L2)')
})

test('leaves non-file and remote file links unchanged', () => {
  assert.equal(
    rewriteFileLinks('[web](https://example.com/a) <https://example.com/b> [rel](./a.ts) [mail](mailto:a@example.com)'),
    '[web](https://example.com/a) <https://example.com/b> [rel](./a.ts) [mail](mailto:a@example.com)',
  )
  assert.equal(rewriteFileLinks('[share](file://server/share/file.kt)'), '[share](file://server/share/file.kt)')
  assert.equal(rewriteFileLinks('<file://server/share/file.kt>'), '<file://server/share/file.kt>')
})

test('preserves fenced and inline code while rewriting surrounding links', () => {
  const input = 'Inline `[x](file:///Users/a/inline.kt)` then [real](file:///Users/a/real.kt).\n\n'
    + '```md\n[kept](file:///Users/a/kept.kt)\n```\n\n'
    + 'After [after](file:///Users/a/after.kt).\n'
    + '~~~\n<file:///Users/a/tilde.kt>\n~~~\n'
    + '[end](file:///Users/a/end.kt)'
  assert.equal(rewriteFileLinks(input),
    'Inline `[x](file:///Users/a/inline.kt)` then [real](/Users/a/real.kt).\n\n'
    + '```md\n[kept](file:///Users/a/kept.kt)\n```\n\n'
    + 'After [after](/Users/a/after.kt).\n'
    + '~~~\n<file:///Users/a/tilde.kt>\n~~~\n'
    + '[end](/Users/a/end.kt)')
})

test('produces the same text when links are split across arbitrary chunks', () => {
  const input = 'See [A](file:///Users/a(1)/a.kt) and <file:///Users/b.kt>.\n'
    + '```md\n[code](file:///Users/c.kt)\n```\n'
    + 'End [D](file:///Users/d.kt "title").'
  const expected = rewriteFileLinks(input)
  const rewriter = new FileLinkRewriter()
  let output = ''
  for (const character of input) output += rewriter.push(character)
  output += rewriter.flush()
  assert.equal(output, expected)
})

test('flush releases incomplete Markdown unchanged', () => {
  for (const input of [
    '[x](file',
    '<file:///Users/a/file.kt',
    '[x](file:///Users/a/unclosed',
    '```\nunfinished fence',
  ]) {
    const rewriter = new FileLinkRewriter()
    let output = ''
    for (const character of input) output += rewriter.push(character)
    output += rewriter.flush()
    assert.equal(output, input)
  }
})

test('fileUrlToLocalPath refuses non-file and remote file URLs', () => {
  assert.equal(fileUrlToLocalPath('file:///Users/a/file.kt#L7'), '/Users/a/file.kt#L7')
  assert.equal(fileUrlToLocalPath('FILE:///C:/Users/a/file.kt'), 'C:/Users/a/file.kt')
  assert.equal(fileUrlToLocalPath('https://example.com/file.kt'), undefined)
  assert.equal(fileUrlToLocalPath('file://server/share/file.kt'), undefined)
  assert.equal(fileUrlToLocalPath('not a url'), undefined)
})

test('file mention resolution accepts unique paths and rejects ambiguous basenames', () => {
  const resolve = createFileMentionResolver(() => [
    '/repo/a/File.kt',
    '/repo/b/Other.kt',
    '/repo/c/Dup.kt',
    '/repo/d/Dup.kt',
    'C:\\repo\\e\\Win.kt',
  ])
  assert.equal(resolve('File.kt'), '/repo/a/File.kt')
  assert.equal(resolve('./File.kt'), '/repo/a/File.kt')
  assert.equal(resolve('/repo/b/Other.kt'), '/repo/b/Other.kt')
  assert.equal(resolve('a/File.kt'), '/repo/a/File.kt')
  assert.equal(resolve('Dup.kt'), undefined)
  assert.equal(resolve('Missing.kt'), undefined)
  assert.equal(resolve('Win.kt'), 'C:\\repo\\e\\Win.kt')
})

test('resolved inline-code file names become local file links without nested links', () => {
  const resolveMention = createFileMentionResolver(() => [
    '/Users/a/File.kt',
    '/Users/a/Other.kt',
    '/Users/a b/File (1).kt',
  ])
  const options = { resolveMention }
  assert.equal(
    rewriteFileLinks('Use `File.kt` and `Missing.kt`.', options),
    'Use [`File.kt`](/Users/a/File.kt) and `Missing.kt`.',
  )
  assert.equal(
    rewriteFileLinks('Path `/Users/a/Other.kt`.', options),
    'Path [`/Users/a/Other.kt`](/Users/a/Other.kt).',
  )
  assert.equal(
    rewriteFileLinks('`File (1).kt`', options),
    '[`File (1).kt`](/Users/a%20b/File%20%281%29.kt)',
  )
  assert.equal(
    rewriteFileLinks('[`File.kt`](file:///Users/a/File.kt)', options),
    '[`File.kt`](/Users/a/File.kt)',
  )
  assert.equal(
    rewriteFileLinks('```\n`File.kt`\n```\n`File.kt`', options),
    '```\n`File.kt`\n```\n[`File.kt`](/Users/a/File.kt)',
  )
})

test('a resolved inline-code mention at the end of a block is handled by flush', () => {
  const rewriter = new FileLinkRewriter({
    resolveMention: createFileMentionResolver(() => ['/Users/a/File.kt']),
  })
  assert.equal(
    rewriter.push('Use `File.kt`') + rewriter.flush(),
    'Use [`File.kt`](/Users/a/File.kt)',
  )
})
