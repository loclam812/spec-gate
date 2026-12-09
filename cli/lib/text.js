// C1 must not match inside C12, ABC1, C1b or #C1C1C1, but may follow a lowercase word, as in a
// Go test name (TestC1_LateRefund).
export function mentionsId(text, id) {
  return new RegExp(`(?<![0-9A-Z])${id}(?![0-9A-Za-z])`).test(text)
}

export function splitRequest(text) {
  return text
    .split(/(?<=[.!?。])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean)
    .map((sentence, index) => ({ id: `S${index + 1}`, text: sentence }))
}

const MOCK_CALL = /\b(?:vi|jest)\.(?:mock|doMock)\(\s*(?:import\(\s*)?(['"`])([^'"`]+)\1|\bmock\.module\(\s*(['"`])([^'"`]+)\3/g
const IMPORT = /\bfrom\s*(['"`])([^'"`]+)\1|\b(?:import|require)\(\s*(['"`])([^'"`]+)\3/g

// shortcut: matches vitest, jest and node:test call text, comments included; Go and .NET mocks are not seen.
export function mockedImports(source) {
  const specifiers = (text, pattern) => [...text.matchAll(pattern)].map((m) => m[2] ?? m[4])
  const imported = new Set(specifiers(source.replace(MOCK_CALL, ''), IMPORT))
  return [...new Set(specifiers(source, MOCK_CALL))].filter((specifier) => imported.has(specifier))
}
