const UX_SOURCE = /^(figma:|screenshot:|existing-screen:)\S+( .*)?$|^none-agreed$/

export const UX_SOURCE_UNASKED = [
  'ux.source: give a UX source or ask for one (a question with about: ux-source)',
  "ux.source: none-agreed needs the user's answer to a question with about: ux-source",
]

export function uxSourceErrors(source, asked, context) {
  if (source === '') return asked ? [] : [UX_SOURCE_UNASKED[0]]
  if (!UX_SOURCE.test(source)) return ['ux.source: use figma:<url>, screenshot:<path>, existing-screen:<route> or none-agreed']
  if (source === 'none-agreed' && !context.uxSourceAgreed && !asked) {
    return [UX_SOURCE_UNASKED[1]]
  }
  return []
}

export const BASES = ['request', 'decision', 'domain', 'assumed']
export const RISKS = ['high', 'low']
export const LAYERS = ['unit', 'integration', 'e2e', 'ui']
export const MAX_CASES = 30

const TWO_OUTCOMES = /\beither\b.*\bor\b|\band\/or\b/i
const list = (value) => (Array.isArray(value) ? value : [])
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== ''
const isMapping = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const duplicates = (ids) => [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))]

function sentenceErrors(sentences, ids, context) {
  const listed = sentences.map((s) => s.id)
  return [
    ...context.sentenceIds.filter((id) => !listed.includes(id)).map((id) => `sentence ${id} of the request is not in cases.yaml`),
    ...sentences.filter((s) => list(s.cases).length === 0 && !nonEmpty(s.non_testable)).map((s) => `sentence ${s.id} is covered by no case`),
    ...sentences.flatMap((s) => list(s.cases).filter((id) => !ids.has(id)).map((id) => `sentence ${s.id} refers to unknown case ${id}`)),
  ]
}

// A decision is an answered behaviour question: an "unknown" answer settles nothing, and a
// UX-source answer says where the design lives, not how the feature behaves. The run's entries
// carry a question id and the project's a date, so blocks are read by their Answer line only.
export function decisionsOnRecord(runDecisions, projectDecisions) {
  const answered = (text) =>
    text.split(/^- /m).slice(1).some((block) => !/\(about: ux-source[,)]/.test(block) && /^\s*Answer:\s*(?!unknown\b)\S/im.test(block))
  return answered(runDecisions) || answered(projectDecisions)
}

function caseErrors(cases, context = {}) {
  return [
    ...(context.decisionsRecorded === false
      ? cases.filter((c) => c.basis === 'decision').map((c) => `case ${c.id}: basis is decision, but no answer or project decision is on record; use request or assumed`)
      : []),
    ...duplicates(cases.map((c) => c.id)).map((id) => `duplicate case id ${id}`),
    ...cases.filter((c) => !/^C\d+$/.test(String(c.id))).map((c) => `case id ${c.id} must look like C1, C2, ...`),
    ...cases.flatMap((c) => [
      ...(nonEmpty(c.when) && nonEmpty(c.then) ? [] : [`case ${c.id} needs both when and then`]),
      ...(BASES.includes(c.basis) ? [] : [`case ${c.id}: basis must be request, decision or assumed`]),
      ...(RISKS.includes(c.risk) ? [] : [`case ${c.id}: risk must be high or low`]),
      ...(LAYERS.includes(c.layer) ? [] : [`case ${c.id}: layer must be one of ${LAYERS.join(', ')}`]),
      ...(TWO_OUTCOMES.test(String(c.then ?? '')) ? [`case ${c.id}: then offers two outcomes ("either … or", "and/or"); pick the one the purpose of the feature implies and mark it assumed, or ask`] : []),
    ]),
  ]
}

const quoted = (words) => list(words).map((word) => `"${word}"`).join(', ') || 'a screen, page, dialog or form'

// The UI words are a keyword match: "page" may be a page of results, so the QC can overrule it with a reason.
const uiUnset = (words) =>
  `ui: the request says ${quoted(words)}; if that is a screen the user sees, set ui: true; if not (a page of results, a page reload), keep ui: false and add ui_reason: "<why it is not a screen>"; or ask (about: ux-source)`

function uiErrors(doc, questions, context) {
  if (typeof doc.ui !== 'boolean') return ['ui: set true or false']
  const asked = questions.some((q) => q.about === 'ux-source')
  if (doc.ui !== true) {
    return context.uiRequest && !asked && !nonEmpty(doc.ui_reason) ? [uiUnset(context.uiWords)] : []
  }
  return uxSourceErrors(isMapping(doc.ux) ? String(doc.ux.source ?? '').trim() : '', asked, context)
}

export const MAX_QUESTIONS = 4

export const highRiskAssumed = (id) => `case ${id} is high risk and assumed: ask about it (a question), or settle it from the request`

// Lowering an assumed case from high to low risk would slip it past the ask-or-settle check.
function loweredRisk(cases, previous) {
  const before = new Map(list(previous?.cases).filter(isMapping).map((c) => [c.id, c.risk]))
  return cases
    .filter((c) => c.basis === 'assumed' && c.risk === 'low' && before.get(c.id) === 'high')
    .map((c) => `case ${c.id} was high risk and is still assumed: ask about it or settle it, do not lower its risk`)
}

const SPLIT_ERROR = 'split: list two to six smaller requests, each one sentence or more'
const MAX_SPLIT = 6

// A request too large to cover within MAX_CASES comes back as smaller requests to run one by one.
export const isSplit = (doc) => isMapping(doc) && doc.split !== undefined

export function casesDocErrors(doc, context) {
  if (!isMapping(doc)) return ['cases.yaml is not a YAML mapping']
  if (isSplit(doc)) {
    const parts = list(doc.split)
    return parts.length >= 2 && parts.length <= MAX_SPLIT && parts.every(nonEmpty) ? [] : [SPLIT_ERROR]
  }
  const cases = list(doc.cases).filter(isMapping)
  const sentences = list(doc.sentences).filter(isMapping)
  const questions = list(doc.questions).filter(isMapping)
  return [
    ...(cases.length === 0 ? ['cases: the request has nothing to test; write at least one case'] : []),
    ...(cases.length > MAX_CASES ? [`cases: ${cases.length} cases; keep the ${MAX_CASES} riskiest`] : []),
    ...sentenceErrors(sentences, new Set(cases.map((c) => c.id)), context),
    ...caseErrors(cases, context),
    // Once the user could not answer, an assumption is all that is left.
    // Only the first round must ask: later rounds have used their questions, and refusing there
    // would only get the run stuck.
    ...(questions.length < MAX_QUESTIONS && !context.unknownAnswers && !context.round
      ? cases.filter((c) => c.basis === 'assumed' && c.risk === 'high').map((c) => highRiskAssumed(c.id))
      : []),
    ...loweredRisk(cases, context.previous),
    ...questions.filter((q) => list(context.answeredIds).includes(q.id)).map((q) => `question ${q.id} was already answered (see Decisions); use the answer instead of asking again`),
    ...(questions.length > MAX_QUESTIONS ? [`questions: ${questions.length} questions; ask at most ${MAX_QUESTIONS} per round, the riskiest first`] : []),
    ...duplicates(questions.map((q) => q.id)).map((id) => `duplicate question id ${id}`),
    ...uiErrors(doc, questions, context),
  ]
}

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`

const uiNote = (doc) => {
  if (doc?.ui === true) return `; UX source: ${doc.ux?.source}`
  return nonEmpty(doc?.ui_reason) ? `; no UI: ${doc.ui_reason.trim().replace(/\.$/, '')}` : ''
}

export function readySummary(doc, { casesPath }) {
  const cases = list(doc?.cases).filter(isMapping)
  const count = (basis) => cases.filter((c) => c.basis === basis).length
  const checkLines = cases.filter((c) => c.basis === 'assumed' || c.basis === 'domain').map((c) => `- ${c.id} (${c.basis}, ${c.risk}): when ${c.when}, then ${c.then}`)
  // The QC labels its own cases; a high-risk behaviour it invented and called request or decision
  // would otherwise reach the writer unseen.
  const givenHigh = cases.filter((c) => c.risk === 'high' && (c.basis === 'request' || c.basis === 'decision')).map((c) => `- ${c.id} (${c.basis}): when ${c.when}, then ${c.then}`)
  return [
    '# Ready to write tests',
    '',
    `${plural(cases.length, 'case')}${uiNote(doc)}.`,
    '',
    '## Check these',
    '',
    ...(checkLines.length > 0 ? checkLines : ['Nothing: no case rests on an assumption.']),
    '',
    ...(givenHigh.length > 0 ? ['## High risk, taken as given', '', ...givenHigh, ''] : []),
    `${plural(count('request'), 'case')} straight from the request, ${count('decision')} from your answers. All cases: ${casesPath}`,
    '',
  ].join('\n')
}
