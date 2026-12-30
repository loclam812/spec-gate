import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, posix, relative } from 'node:path'
import { tryGit } from './exec.js'
import { projectDir, slugFromPath } from './store.js'

export const KNOWLEDGE_SECTIONS = ['Run', 'Where tests go', 'Helpers and fixtures', 'Mocking rules', 'Known traps', 'Domain terms']
const MAX_LINES = 200

export function knowledgePaths(repo, slug, env) {
  return { repo: join(repo, '.claude', 'testing.md'), store: join(projectDir(slug, env), 'knowledge.md') }
}

// The slug a repository had before it got an origin remote, so its file is not lost when one is added.
function storePathBeforeRemote(repo, env) {
  const gitDir = tryGit(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  return gitDir ? [knowledgePaths(repo, slugFromPath(gitDir), env).store] : []
}

export function findKnowledge(repo, slug, env) {
  const paths = knowledgePaths(repo, slug, env)
  const path = [paths.repo, paths.store, ...storePathBeforeRemote(repo, env)].find((candidate) => existsSync(candidate))
  return path ? { path, text: readFileSync(path, 'utf8') } : null
}

const headings = (text) => text.split('\n').filter((line) => line.startsWith('## ')).map((line) => line.slice(3).trim())

export function knowledgeErrors(text) {
  const present = headings(text)
  const missing = KNOWLEDGE_SECTIONS.filter((name) => !present.includes(name)).map((name) => `knowledge: missing section "## ${name}"`)
  const lines = text.replace(/\n$/, '').split('\n').length
  return [...missing, ...(lines > MAX_LINES ? [`knowledge: keep it under ${MAX_LINES} lines (it has ${lines})`] : [])]
}

export function section(text, name) {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => line.trim() === `## ${name}`)
  if (start === -1) return ''
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '))
  return lines.slice(start + 1, end === -1 ? undefined : end).join('\n').trim()
}

// A repository can name its own bug-reproduction skill; fix-bug reproduces through it and runs its after-fix checks.
export function bugSkill(text) {
  return /^Bug-reproduction skill:\s*(\S+)/m.exec(text ?? '')?.[1] ?? null
}

// A repository can name its own test-writing skill; spec-to-tests' writer then writes through it.
export function testSkill(text) {
  return /^Test-writing skill:\s*(\S+)/m.exec(text ?? '')?.[1] ?? null
}

function sourcePaths(text) {
  const entries = text.split('\n').filter((line) => line.startsWith('Source:')).flatMap((line) => line.slice('Source:'.length).split(','))
  const paths = entries.map((entry) => posix.normalize(entry.replace(/\(.*?\)|`/g, '').trim().split(/\s+/)[0]).replace(/^\/+/, ''))
  return [...new Set(paths)].filter((path) => path !== '.' && !path.startsWith('..'))
}

const gitLines = (repo, args) => tryGit(repo, ['-c', 'core.quotePath=false', ...args])?.split('\n').filter(Boolean) ?? []

// A checkout rewrites the modification time of a tracked file, so a committed knowledge file dates from its commit.
function writtenAt(path, repo) {
  const inRepo = relative(repo, path)
  const committed = !inRepo.startsWith('..') && tryGit(repo, ['status', '--porcelain', '--', inRepo]) === ''
  const seconds = committed ? Number(tryGit(repo, ['log', '-1', '--format=%ct', '--', inRepo])) : 0
  // --since includes its own second, which is the commit that wrote the file.
  return seconds ? new Date((seconds + 1) * 1000) : statSync(path).mtime
}

// A hand edit checks one line, not the file: the draft is the last copy that was checked against the code.
function checkedAt(found, repo, draft) {
  const written = writtenAt(found.path, repo)
  const drafted = draft ? statSync(draft, { throwIfNoEntry: false })?.mtime : null
  return drafted && drafted < written ? drafted : written
}

const covers = (files, source) => files.some((file) => file === source || file.startsWith(`${source.replace(/\/$/, '')}/`))

function changedSources(text, since, repo) {
  const cited = sourcePaths(text)
  if (cited.length === 0) return { sources: [], changed: [] }
  const committed = gitLines(repo, ['log', `--since=${since.toISOString()}`, '--name-only', '--relative', '--format=', '--', ...cited])
  const tracked = gitLines(repo, ['ls-files', '--', ...cited])
  const present = (path) => existsSync(join(repo, path))
  // A cited path that is gone counts only when git saw it go; the rest of a Source line is prose.
  const sources = cited.filter((path) => present(path) || covers(committed, path))
  const byCommits = (path) => !present(path) || covers(tracked, path)
  return { sources, changed: sources.filter((path) => (byCommits(path) ? covers(committed, path) : statSync(join(repo, path)).mtime > since)) }
}

function unnamedBugSkill(text, repo) {
  if (bugSkill(text)) return null
  const skills = join(repo, '.claude', 'skills')
  const names = statSync(skills, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(skills) : []
  const declined = [...text.matchAll(/^Not a bug-reproduction skill:\s*([\w-]+)/gm)].map((match) => match[1])
  return names.find((name) => /\bbug/i.test(name) && !declined.includes(name) && existsSync(join(skills, name, 'SKILL.md'))) ?? null
}

// Stale: half of the cited sources changed since the file was written, or the repository has a bug skill the file does not rule on.
export function staleness(found, repo, draft) {
  if (!found) return null
  try {
    const since = checkedAt(found, repo, draft)
    const { sources, changed } = changedSources(found.text, since, repo)
    const skill = unnamedBugSkill(found.text, repo)
    if (changed.length * 2 < Math.max(sources.length, 1) && !skill) return null
    return { since: since.toISOString().slice(0, 10), sources_changed: changed, sources_total: sources.length, unnamed_bug_skill: skill }
  } catch {
    // The check is advice: it must not take `knowledge path` down with it.
    return null
  }
}
