import test from 'node:test'
import assert from 'node:assert/strict'
import { isReadOnlyShellCommand } from '../read-only-command.js'

test('recognizes conservative read-only shell queries', () => {
  const allowed = [
    'ls -la',
    'pwd',
    'cat README.md',
    'rg -n "inertia|scroll" src | head -n 40',
    'find . -maxdepth 3 -type f -name "*.ts"',
    'echo "--- title ---" && ls -la',
    "grep -RIn 'computer-use' . | head -n 20",
    'jq -r ".name" package.json',
    'cat "dir with spaces/file.txt" | wc -l',
    "echo '$(literal)'",
    'rg -- --pre pattern',
    'printf "%s\\n" "a > b"',
    'find . -name \'*.ts\' -print',
  ]
  for (const command of allowed) {
    assert.equal(isReadOnlyShellCommand(command), true, command)
  }
})

test('rejects shell writes, execution, substitution, and control operators', () => {
  const denied = [
    'rm -rf build',
    'echo hi > out.txt',
    'ls; touch x',
    'ls && touch x',
    'ls || pwd',
    'ls & pwd',
    'ls | sh',
    '(ls)',
    'ls # comment',
    'cat $(echo file)',
    'cat `echo file`',
    'cat "x$(rm -rf)"',
    'find . -delete',
    'find . -exec rm {} +',
    "find . -name x -fprintf out.txt '%p'",
    "rg --pre='sh -c' pattern",
    'rg -z pattern',
    'rg -zr pattern',
    'ls *.ts',
    'find . -name *.ts',
    'bash -c ls',
    'FOO=1 ls',
    '/bin/ls',
    'git status',
    "sed -n '1,5p' file",
    'echo "unterminated',
    '',
    undefined,
  ]
  for (const command of denied) {
    assert.equal(isReadOnlyShellCommand(command), false, String(command))
  }
})
