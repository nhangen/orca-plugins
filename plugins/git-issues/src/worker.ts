// The plugin's own worker running in Node.js on the Orca host.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import type { JsonValue } from 'orca/host'
import type { GitBranch, GitIssue, GitPullRequest, RepoCandidate, RepoContext, ResolvedBy } from './protocol'

const exec = promisify(execFile)
const STORAGE_KEY = 'latestContext'
const CHOICES_KEY = 'workspaceChoices'

export interface WorkerState {
  /** Picks made this session; they win over storage so a pick holds even when the write failed. */
  sessionChoices: Map<string, string>
  latestPostedRequestedAt: number
  lastRequestedAt: number
  /** requestedAt only orders contexts from one worker; a restarted worker starts a new epoch. */
  epoch: string
  /** Serializes CHOICES_KEY read-modify-writes so a prune cannot overwrite a concurrent pick. */
  choicesQueue: Promise<void>
  /** terminalId → workspaceId, learned from agent.status.changed events; one hit identifies the focused workspace. */
  terminalOwners: Map<string, string>
  /** terminalId → workspace path resolved through the Orca CLI; terminal ids are stable per incarnation. */
  focusedPathCache: Map<string, string | null>
  /** One CLI spawn per handle at a time; concurrent collects share it. */
  focusedPathLookups: Map<string, Promise<string | null>>
  /** Cached remote environment names from `orca environment list` to query paired terminals or worktrees. */
  environmentsCache?: string[]
}

export function createWorkerState(): WorkerState {
  return {
    sessionChoices: new Map(),
    latestPostedRequestedAt: 0,
    lastRequestedAt: 0,
    epoch: randomUUID(),
    choicesQueue: Promise.resolve(),
    terminalOwners: new Map(),
    focusedPathCache: new Map(),
    focusedPathLookups: new Map()
  }
}

function parseStoredChoices(stored: JsonValue | null): Map<string, string> {
  const map = new Map<string, string>()
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    for (const [key, path] of Object.entries(stored)) {
      if (typeof path === 'string') map.set(key, path)
    }
  }
  return map
}

async function readChoices(orca: OrcaWorkerApi, state: WorkerState): Promise<Map<string, string>> {
  let stored = new Map<string, string>()
  try {
    stored = parseStoredChoices(await orca.storage.get(CHOICES_KEY))
  } catch (err: any) {
    console.error('git-issues: could not read workspace picks:', err?.message || String(err))
  }
  return new Map([...stored, ...state.sessionChoices])
}

function updateStoredChoices(
  orca: OrcaWorkerApi,
  state: WorkerState,
  mutate: (choices: Map<string, string>) => boolean
): Promise<void> {
  const run = state.choicesQueue.then(async () => {
    const choices = parseStoredChoices(await orca.storage.get(CHOICES_KEY))
    if (testHooks.afterChoicesRead) await testHooks.afterChoicesRead()
    if (mutate(choices)) await orca.storage.set(CHOICES_KEY, Object.fromEntries(choices))
  })
  state.choicesQueue = run.catch(() => {})
  return run
}

async function pruneChoices(orca: OrcaWorkerApi, state: WorkerState): Promise<void> {
  for (const [key, path] of state.sessionChoices) {
    if (!existsSync(path)) state.sessionChoices.delete(key)
  }
  try {
    await updateStoredChoices(orca, state, (choices) => {
      let changed = false
      for (const [key, path] of choices) {
        if (!existsSync(path)) {
          choices.delete(key)
          changed = true
        }
      }
      return changed
    })
  } catch (err: any) {
    console.error('git-issues: could not prune workspace picks:', err?.message || String(err))
  }
}

// The app's own CLI first: a bare `orca` on PATH can be an unrelated program (the GNOME screen
// reader, Plotly's image exporter), so it is only tried when the bundled binary does not exist.
const ORCA_CLI_CANDIDATES = ['/Applications/Orca.app/Contents/Resources/bin/orca', 'orca']
const TERMINAL_HANDLE = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/
const CACHE_LIMIT = 100

function rememberBounded<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key)
  if (map.size >= CACHE_LIMIT) map.delete(map.keys().next().value as string)
  map.set(key, value)
}

/**
 * A path; null for a definitive answer without one (a stale handle, or a terminal with no local
 * worktree); undefined for anything that may change on retry, such as a runtime that is not ready.
 */
function parseTerminalShow(stdout: string): string | null | undefined {
  let parsed: { ok?: unknown; error?: { code?: unknown }; result?: { terminal?: { worktreePath?: unknown } } }
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.ok !== 'boolean') return undefined
  if (!parsed.ok) return parsed.error?.code === 'terminal_handle_stale' ? null : undefined
  const path = parsed.result?.terminal?.worktreePath
  return typeof path === 'string' && path.length > 0 ? path : null
}

function runOrca(cli: string, args: string[]): Promise<{ stdout: string }> {
  if (testHooks.execOrca) return testHooks.execOrca(cli, args)
  return exec(cli, args, { env: EXEC_ENV, timeout: 5000, maxBuffer: 512 * 1024 })
}

/**
 * Maps a focused terminal handle to its workspace path via `orca terminal show`. Not part of the
 * plugin contract (the JSON shape could change), so every failure degrades to null and the
 * resolution falls back to agent-event correlation, the stored pick, or the picker. Only parsed
 * answers are cached: a timeout or a CLI that is still starting is retried on the next collect.
 * The command also returns a terminal preview; it is parsed in memory and never logged or kept.
 */
function lookupFocusedPath(state: WorkerState, terminalId: string): Promise<string | null> {
  if (!TERMINAL_HANDLE.test(terminalId)) return Promise.resolve(null)
  const cached = state.focusedPathCache.get(terminalId)
  if (cached !== undefined) return Promise.resolve(cached)
  const pending = state.focusedPathLookups.get(terminalId)
  if (pending) return pending
  const lookup = queryTerminalPath(state, terminalId).finally(() => state.focusedPathLookups.delete(terminalId))
  state.focusedPathLookups.set(terminalId, lookup)
  return lookup
}

/**
 * The first CLI candidate that runs answers, success or failure: a bare `orca` on PATH is only
 * tried when the bundled binary does not exist. Undefined means no answer at all.
 */
async function runOrcaFirst(args: string[]): Promise<string | undefined> {
  for (const cli of ORCA_CLI_CANDIDATES) {
    try {
      return (await runOrca(cli, args)).stdout
    } catch (err: any) {
      if (err?.code === 'ENOENT') continue
      return typeof err?.stdout === 'string' && err.stdout.length > 0 ? err.stdout : undefined
    }
  }
  return undefined
}

function parseJson(stdout: string | undefined): any {
  if (!stdout) return undefined
  try {
    return JSON.parse(stdout)
  } catch {
    return undefined
  }
}

/** Null when the environment list could not be read, so callers can tell "none" from "unknown". */
async function getEnvironments(state: WorkerState): Promise<string[] | null> {
  if (state.environmentsCache) return state.environmentsCache
  const parsed = parseJson(await runOrcaFirst(['environment', 'list', '--json']))
  if (!parsed?.ok || !Array.isArray(parsed?.result?.environments)) return null
  const envs: string[] = []
  for (const e of parsed.result.environments as Array<{ name?: unknown; id?: unknown }>) {
    const name = typeof e?.name === 'string' ? e.name : typeof e?.id === 'string' ? e.id : null
    if (name) envs.push(name)
  }
  state.environmentsCache = envs
  return envs
}

function isPairedStale(stdout: string | null): boolean {
  const p = parseJson(stdout ?? undefined)
  return (
    p?.ok === false &&
    p?.error?.code === 'terminal_handle_stale' &&
    Array.isArray(p?.error?.data?.nextSteps) &&
    p.error.data.nextSteps.some((s: unknown) => typeof s === 'string' && s.includes('--environment'))
  )
}

async function queryTerminalPath(state: WorkerState, terminalId: string): Promise<string | null> {
  for (const cli of ORCA_CLI_CANDIDATES) {
    let stdout: string | null = null
    try {
      ;({ stdout } = await runOrca(cli, ['terminal', 'show', `--terminal=${terminalId}`, '--json']))
    } catch (err: any) {
      if (err?.code === 'ENOENT') continue
      // A stale handle exits 1 with its JSON answer on stdout.
      if (typeof err?.stdout === 'string' && err.stdout.length > 0) {
        stdout = err.stdout
      }
    }

    let path = stdout ? parseTerminalShow(stdout) : undefined
    if (path === null && isPairedStale(stdout)) {
      const envs = await getEnvironments(state)
      let unknown = envs === null
      for (const env of envs ?? []) {
        const envPath = parseTerminalShow(
          (await runOrcaFirst(['terminal', 'show', `--environment=${env}`, `--terminal=${terminalId}`, '--json'])) ?? ''
        )
        if (typeof envPath === 'string') {
          path = envPath
          break
        }
        if (envPath === undefined) unknown = true
      }
      if (path === null && unknown) return null
    }

    if (path === undefined) return null
    rememberBounded(state.focusedPathCache, terminalId, path)
    return path
  }
  return null
}

/**
 * The project of the one active remote worktree on the focused branch. It is not tied to the
 * focused workspace, so it only preselects a picker candidate and never resolves on its own.
 */
async function lookupActiveRemoteProject(state: WorkerState, activeBranch: string | null): Promise<string | null> {
  if (activeBranch == null) return null
  const projects = new Set<string>()
  for (const env of (await getEnvironments(state)) ?? []) {
    const parsed = parseJson(await runOrcaFirst(['worktree', 'ps', `--environment=${env}`, '--json']))
    if (!parsed?.ok || !Array.isArray(parsed?.result?.worktrees)) continue
    for (const wt of parsed.result.worktrees as Array<Record<string, unknown>>) {
      const active = Boolean(wt?.hasHostSidebarActivity || wt?.sidebarStatus === 'active' || wt?.status === 'active' || wt?.isActive)
      if (!active || typeof wt.branch !== 'string' || stripRef(wt.branch) !== activeBranch) continue
      const name =
        typeof wt.repo === 'string' ? wt.repo : typeof wt.path === 'string' ? wt.path.split(/[/\\]+/).filter(Boolean).pop() : undefined
      if (name) projects.add(name)
    }
  }
  return projects.size === 1 ? [...projects][0] : null
}

const EXEC_ENV = {
  ...process.env,
  PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin'}`
}

export function parseGitRemote(url: string): string | null {
  const trimmed = url.trim()
  const match = trimmed.match(/[:/]([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+?)(?:\.git)?$/)
  if (!match) return null
  const [, owner, repo] = match
  if ([owner, repo].some((segment) => segment === '.' || segment === '..')) return null
  return `${owner}/${repo}`
}

export function parseGitBranches(stdout: string): { branches: GitBranch[]; currentBranch: string | null } {
  const lines = stdout.trim().split('\n').filter(Boolean)
  const branches: GitBranch[] = []
  let currentBranch: string | null = null

  for (const line of lines) {
    const parts = line.split('|')
    const name = parts[0]?.trim()
    if (!name) continue
    const isHead = parts[1]?.trim() === '*'
    const upstream = parts[2]?.trim() || undefined
    const lastCommitSubject = parts[3]?.trim() || undefined
    const lastCommitDate = parts[4]?.trim() || undefined

    if (isHead) {
      currentBranch = name
    }

    branches.push({
      name,
      isHead,
      upstream,
      lastCommitSubject,
      lastCommitDate
    })
  }

  return { branches, currentBranch }
}

const GITHUB_API_HEADERS = {
  Accept: 'application/vnd.github.v3+json',
  'User-Agent': 'Orca-Git-Issues-Plugin'
}

/**
 * Open issues and PRs are read first and separately, so recent closed/merged history can never
 * push an older open item off a single `--state all` page. The cap is well above a human queue;
 * the UI shows open items, plus recent history for the Closed/Merged filters.
 */
const OPEN_LIMIT = 1000
const HISTORY_LIMIT = 200
const REST_PAGE_SIZE = 100

function runGh(args: string[], cwd: string): Promise<{ stdout: string }> {
  if (testHooks.execGh) return testHooks.execGh(args)
  return exec('gh', args, { cwd, env: EXEC_ENV, timeout: 15000, maxBuffer: 8 * 1024 * 1024 })
}

/** Why the gh CLI failed, for an error message that would otherwise name only the REST fallback's failure. */
function ghFailureReason(err: any): string {
  const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : ''
  const reason = String(stderr || err?.message || err).split('\n')[0]
  return reason.length > 300 ? `${reason.slice(0, 300)}…` : reason
}

function dedupeByNumber<T extends { number: number }>(items: T[]): T[] {
  const byNumber = new Map<number, T>()
  for (const item of items) {
    if (!byNumber.has(item.number)) byNumber.set(item.number, item)
  }
  return [...byNumber.values()]
}

/** The next URL from a GitHub `Link: <…>; rel="next"` header, if one is present. */
function nextPageUrl(link: string | null): string | null {
  const match = link?.match(/<([^>]+)>\s*;\s*rel="next"/)
  return match ? match[1] : null
}

/** Reads every page of a GitHub REST list, capped so one enormous repo cannot stall the panel. */
async function fetchAllPages(url: string, maxPages: number): Promise<any[]> {
  const items: any[] = []
  let next: string | null = url
  for (let page = 0; next && page < maxPages; page++) {
    const response = await (testHooks.fetch ?? fetch)(next, { headers: GITHUB_API_HEADERS })
    if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`)
    const raw = await response.json()
    if (!Array.isArray(raw)) throw new Error('unexpected GitHub API response')
    items.push(...raw)
    next = nextPageUrl(response.headers.get('link'))
  }
  return items
}

async function listIssuesWithGh(repoSlug: string, cwd: string, state: string, limit: number): Promise<any[]> {
  const { stdout } = await runGh(
    ['issue', 'list', '--repo', repoSlug, '--state', state, '--limit', String(limit), '--json', 'number,title,state,url,author,updatedAt,labels'],
    cwd
  )
  const raw = JSON.parse(stdout)
  if (!Array.isArray(raw)) throw new Error('unexpected gh issue list output')
  return raw
}

async function listPullRequestsWithGh(repoSlug: string, cwd: string, state: string, limit: number): Promise<any[]> {
  const { stdout } = await runGh(
    [
      'pr',
      'list',
      '--repo',
      repoSlug,
      '--state',
      state,
      '--limit',
      String(limit),
      '--json',
      'number,title,state,isDraft,url,author,updatedAt,headRefName,baseRefName,labels,mergedAt'
    ],
    cwd
  )
  const raw = JSON.parse(stdout)
  if (!Array.isArray(raw)) throw new Error('unexpected gh pr list output')
  return raw
}

function mapGhIssue(item: any, repoSlug: string): GitIssue {
  return {
    number: Number(item.number),
    title: String(item.title ?? ''),
    state: String(item.state).toUpperCase() === 'CLOSED' ? 'CLOSED' : 'OPEN',
    url: String(item.url ?? `https://github.com/${repoSlug}/issues/${item.number}`),
    author: item.author?.login || item.author?.name || undefined,
    updatedAt: String(item.updatedAt ?? ''),
    updatedAtMs: item.updatedAt ? new Date(item.updatedAt).getTime() : undefined,
    labels: Array.isArray(item.labels)
      ? item.labels.map((l: any) => ({ name: String(l.name), color: l.color ? String(l.color) : undefined }))
      : [],
    commentsCount: typeof item.commentsCount === 'number' ? item.commentsCount : undefined
  }
}

function mapRestIssue(item: any, repoSlug: string): GitIssue {
  return {
    number: Number(item.number),
    title: String(item.title ?? ''),
    state: String(item.state).toUpperCase() === 'CLOSED' ? 'CLOSED' : 'OPEN',
    url: String(item.html_url ?? `https://github.com/${repoSlug}/issues/${item.number}`),
    author: item.user?.login || undefined,
    updatedAt: String(item.updated_at ?? ''),
    updatedAtMs: item.updated_at ? new Date(item.updated_at).getTime() : undefined,
    labels: Array.isArray(item.labels)
      ? item.labels.map((l: any) => ({ name: String(l.name), color: l.color ? String(l.color) : undefined }))
      : [],
    commentsCount: typeof item.comments === 'number' ? item.comments : undefined
  }
}

function mapGhPullRequest(item: any, repoSlug: string): GitPullRequest {
  const upper = String(item.state).toUpperCase()
  return {
    number: Number(item.number),
    title: String(item.title ?? ''),
    state: upper === 'MERGED' ? 'MERGED' : upper === 'CLOSED' ? 'CLOSED' : 'OPEN',
    isDraft: Boolean(item.isDraft),
    url: String(item.url ?? `https://github.com/${repoSlug}/pull/${item.number}`),
    author: item.author?.login || item.author?.name || undefined,
    updatedAt: String(item.updatedAt ?? ''),
    updatedAtMs: item.updatedAt ? new Date(item.updatedAt).getTime() : undefined,
    mergedAt: item.mergedAt ? String(item.mergedAt) : undefined,
    headRefName: item.headRefName ? String(item.headRefName) : undefined,
    baseRefName: item.baseRefName ? String(item.baseRefName) : undefined,
    labels: Array.isArray(item.labels)
      ? item.labels.map((l: any) => ({ name: String(l.name), color: l.color ? String(l.color) : undefined }))
      : []
  }
}

function mapRestPullRequest(item: any, repoSlug: string): GitPullRequest {
  return {
    number: Number(item.number),
    title: String(item.title ?? ''),
    state: item.merged_at ? 'MERGED' : String(item.state).toUpperCase() === 'CLOSED' ? 'CLOSED' : 'OPEN',
    isDraft: Boolean(item.draft),
    url: String(item.html_url ?? `https://github.com/${repoSlug}/pull/${item.number}`),
    author: item.user?.login || undefined,
    updatedAt: String(item.updated_at ?? ''),
    updatedAtMs: item.updated_at ? new Date(item.updated_at).getTime() : undefined,
    mergedAt: item.merged_at ? String(item.merged_at) : undefined,
    headRefName: item.head?.ref ? String(item.head.ref) : undefined,
    baseRefName: item.base?.ref ? String(item.base.ref) : undefined,
    labels: Array.isArray(item.labels)
      ? item.labels.map((l: any) => ({ name: String(l.name), color: l.color ? String(l.color) : undefined }))
      : []
  }
}

export async function fetchGitHubIssues(repoSlug: string, cwd: string): Promise<{ issues: GitIssue[]; error?: string }> {
  let ghReason = ''
  // Option A: Try GitHub CLI first (uses local existing user session)
  try {
    const [open, closed] = await Promise.all([
      listIssuesWithGh(repoSlug, cwd, 'open', OPEN_LIMIT),
      listIssuesWithGh(repoSlug, cwd, 'closed', HISTORY_LIMIT)
    ])
    const issues = dedupeByNumber([...open, ...closed].map((item) => mapGhIssue(item, repoSlug)))
    return { issues }
  } catch (ghErr: any) {
    ghReason = ghFailureReason(ghErr)
    console.error('GH CLI ERROR:', ghErr?.message || String(ghErr), ghErr?.stderr)
    // If gh CLI fails, fall through to public API
  }

  // Option B: Public GitHub REST API fallback
  try {
    const [open, closed] = await Promise.all([
      fetchAllPages(
        `https://api.github.com/repos/${repoSlug}/issues?state=open&per_page=${REST_PAGE_SIZE}`,
        Math.ceil(OPEN_LIMIT / REST_PAGE_SIZE)
      ),
      fetchAllPages(
        `https://api.github.com/repos/${repoSlug}/issues?state=closed&per_page=${REST_PAGE_SIZE}`,
        Math.ceil(HISTORY_LIMIT / REST_PAGE_SIZE)
      )
    ])
    // /issues also returns PRs, and they count against the page budget before this filter (#15).
    const issues = dedupeByNumber(
      [...open, ...closed].filter((item) => !item.pull_request).map((item) => mapRestIssue(item, repoSlug))
    )
    return { issues }
  } catch (apiErr: any) {
    return {
      issues: [],
      error: `Failed to fetch issues: ${apiErr?.message || String(apiErr)}${ghReason ? ` (gh CLI: ${ghReason})` : ''}`
    }
  }
}

export async function fetchPullRequests(
  repoSlug: string,
  cwd: string
): Promise<{ pullRequests: GitPullRequest[]; error?: string }> {
  let ghReason = ''
  // Option A: Try GitHub CLI first (uses local existing user session)
  try {
    const [open, closed] = await Promise.all([
      listPullRequestsWithGh(repoSlug, cwd, 'open', OPEN_LIMIT),
      listPullRequestsWithGh(repoSlug, cwd, 'closed', HISTORY_LIMIT)
    ])
    // `--state closed` includes merged PRs; open rows win a number collision.
    const pullRequests = dedupeByNumber([...open, ...closed].map((item) => mapGhPullRequest(item, repoSlug)))
    return { pullRequests }
  } catch (ghErr: any) {
    ghReason = ghFailureReason(ghErr)
    console.error('GH PR CLI ERROR:', ghErr?.message || String(ghErr), ghErr?.stderr)
  }

  // Option B: Public GitHub REST API fallback
  try {
    const [open, closed] = await Promise.all([
      fetchAllPages(
        `https://api.github.com/repos/${repoSlug}/pulls?state=open&per_page=${REST_PAGE_SIZE}`,
        Math.ceil(OPEN_LIMIT / REST_PAGE_SIZE)
      ),
      fetchAllPages(
        `https://api.github.com/repos/${repoSlug}/pulls?state=closed&per_page=${REST_PAGE_SIZE}`,
        Math.ceil(HISTORY_LIMIT / REST_PAGE_SIZE)
      )
    ])
    const pullRequests = dedupeByNumber([...open, ...closed].map((item) => mapRestPullRequest(item, repoSlug)))
    return { pullRequests }
  } catch (apiErr: any) {
    return {
      pullRequests: [],
      error: `Failed to fetch PRs: ${apiErr?.message || String(apiErr)}${ghReason ? ` (gh CLI: ${ghReason})` : ''}`
    }
  }
}

export interface WorkspaceEntry {
  id?: string
  kind?: 'worktree' | 'folder'
  name?: string
  project?: string | null
  path: string
  branch?: string | null
  hostId?: string | null
}

export interface FocusedTerminal {
  id?: string
  title?: string | null
}

export interface FocusedContext {
  workspaceId?: string | null
  branch?: string | null
  displayName?: string | null
  terminals?: FocusedTerminal[] | null
}

export interface WorkspaceResolution {
  workspacePath: string | null
  activeBranch: string | null
  key: string
  ambiguous: boolean
  resolvedBy: ResolvedBy
  candidates: RepoCandidate[]
}

export function stripRef(branch: string): string {
  return branch.replace(/^refs\/heads\//, '')
}

function choiceKey(branch: string | null, displayName: string | null): string {
  return `${branch ?? '-'}|${displayName ?? '-'}`
}

/** Orca reports this machine as hostId null (unresolved) or 'local'; every other id is a remote host. */
function isLocalWorkspace(w: WorkspaceEntry): boolean {
  return (w.hostId == null || w.hostId === 'local') && existsSync(w.path)
}

/**
 * Extracts a candidate repository or project name from a terminal title or shell prompt.
 * Handles agent task titles ("Review ... | tarottraderhistory"),
 * SSH/remote prompts ("nhang@ML-1: /mnt/c/Projects/DecoN", "user@host: ~/code/my-repo $"),
 * path prompts ("/Users/nhangen/code/repo %"), and user@host directory prompts.
 */
export function extractProjectFromTitle(title: string | null | undefined): string | null {
  if (!title || typeof title !== 'string') return null
  const trimmed = title.trim()
  if (!trimmed) return null

  const pipeMatch = trimmed.match(/\|\s*([a-zA-Z0-9_.-]+)\s*$/)
  if (pipeMatch && pipeMatch[1] && pipeMatch[1] !== '.' && pipeMatch[1] !== '..') {
    return pipeMatch[1]
  }

  const colonPathMatch = trimmed.match(/:\s*([/~\\].*?)(?:\s*[$#%>]|\s*$)/)
  if (colonPathMatch && colonPathMatch[1]) {
    const rawPath = colonPathMatch[1].trim()
    const segments = rawPath.split(/[/\\]+/).filter(Boolean)
    const last = segments[segments.length - 1]
    if (last && last !== '.' && last !== '..') {
      return last
    }
  }

  const pathPromptMatch = trimmed.match(/^([/~\\].*?)(?:\s*[$#%>]|\s*$)/)
  if (pathPromptMatch && pathPromptMatch[1]) {
    const rawPath = pathPromptMatch[1].trim()
    const segments = rawPath.split(/[/\\]+/).filter(Boolean)
    const last = segments[segments.length - 1]
    if (last && last !== '.' && last !== '..') {
      return last
    }
  }

  const userHostMatch = trimmed.match(/^[a-zA-Z0-9_.-]+@[a-zA-Z0-9_.-]+[:\s]+([a-zA-Z0-9_.-]+)(?:\s*[$#%>]|\s*$)/)
  if (userHostMatch && userHostMatch[1] && userHostMatch[1] !== '.' && userHostMatch[1] !== '..') {
    return userHostMatch[1]
  }

  return null
}

const PROJECT_NAME = /^[A-Za-z0-9_.-]+$/
const CLONE_ROOTS = ['code', 'Projects', 'src', 'dev', 'workspace', 'workspaces', 'ML-AI']

/**
 * A local clone named after the project: a sibling or cousin of a known local workspace, or a
 * folder under a common source root. The name comes from remote hosts and terminal titles, so
 * anything that is not a single plain path segment is refused.
 */
export function findLocalCloneForProject(knownWorkspaces: WorkspaceEntry[], projectName: string): string | null {
  if (!PROJECT_NAME.test(projectName) || projectName === '.' || projectName === '..') return null
  if (projectName === 'main' || projectName === 'master') return null
  const roots = new Set<string>()
  for (const w of knownWorkspaces) {
    if (w.path && isLocalWorkspace(w)) {
      roots.add(dirname(w.path))
      roots.add(dirname(dirname(w.path)))
    }
  }
  for (const root of testHooks.cloneRoots ?? CLONE_ROOTS.map((r) => join(homedir(), r))) roots.add(root)
  const wanted = projectName.toLowerCase()
  for (const root of roots) {
    let entries: string[]
    try {
      entries = readdirSync(root)
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.toLowerCase() === wanted && existsSync(join(root, entry, '.git'))) return join(root, entry)
    }
  }
  return null
}

/** The shortest trailing run of folders that tells each path apart from the others. */
function candidateLabels(paths: string[]): string[] {
  const segments = paths.map((p) => p.split('/').filter(Boolean))
  return segments.map((s, i) => {
    for (let depth = 1; depth <= s.length; depth++) {
      const label = s.slice(-depth).join('/')
      const clash = segments.some((other, j) => j !== i && other.slice(-depth).join('/') === label)
      if (!clash) return label
    }
    return paths[i]
  })
}

function baseName(path: string): string {
  return path.split(/[/\\]+/).filter(Boolean).pop() ?? ''
}

function discoveredEntry(path: string): WorkspaceEntry {
  return { id: `discovered:${path}`, kind: 'worktree', name: baseName(path), project: baseName(path), path, branch: null, hostId: 'local' }
}

function matchesProject(w: WorkspaceEntry, projects: Set<string>): boolean {
  const names = [w.project ?? '', w.name ?? '', baseName(w.path)].map((n) => n.toLowerCase())
  return names.some((n) => n.length > 0 && projects.has(n))
}

/**
 * Project signals come in two strengths. Trusted ones (the focused workspace's own remote
 * project, a terminal's real worktree path) may narrow the candidates, add a discovered clone,
 * and rule out unrelated workspaces. Weak ones (terminal titles, which any process can set, and
 * the unbound active-remote-worktree guess) only preselect a candidate in the picker.
 */
export function resolveWorkspace(
  context: FocusedContext | null,
  workspaces: WorkspaceEntry[],
  choices: Map<string, string>,
  terminalOwners: Map<string, string> = new Map(),
  focusedPath: string | null = null,
  hintPath: string | null = null,
  remoteProject: string | null = null
): WorkspaceResolution {
  const activeBranch = context?.branch ? stripRef(context.branch) : null
  const displayName = context?.displayName ?? null
  const key = choiceKey(activeBranch, displayName)
  if (context?.workspaceId) {
    const listed = workspaces.find((w) => w.id === context.workspaceId)
    if (listed?.path && isLocalWorkspace(listed)) {
      return { workspacePath: listed.path, activeBranch, key, ambiguous: false, resolvedBy: 'workspace-id', candidates: [] }
    }
  }

  const pool = workspaces.filter((w) => Boolean(w.path) && isLocalWorkspace(w))

  const isGeneric = (p: string): boolean => {
    const l = p.toLowerCase()
    return l.length === 0 || l === 'main' || l === 'master' || l === activeBranch?.toLowerCase()
  }
  const addTo = (set: Set<string>, p: string | null | undefined): void => {
    const t = p?.trim()
    if (t && !isGeneric(t)) set.add(t.toLowerCase())
  }

  const trusted = new Set<string>()
  if (displayName != null && displayName !== activeBranch) {
    for (const w of workspaces) {
      if (!isLocalWorkspace(w) && w.name === displayName) addTo(trusted, w.project)
    }
  }
  const focused = focusedWorkspace(context, workspaces, terminalOwners)
  if (focused && !isLocalWorkspace(focused)) addTo(trusted, focused.project)
  if (focusedPath && (pool.some((w) => w.path === focusedPath) || findLocalCloneForProject(workspaces, baseName(focusedPath)))) {
    addTo(trusted, baseName(focusedPath))
  }

  const weak = new Set<string>()
  for (const terminal of context?.terminals ?? []) addTo(weak, extractProjectFromTitle(terminal?.title))
  addTo(weak, remoteProject)

  const display = new Set<string>()
  addTo(display, displayName)

  const trustedMatches = trusted.size > 0 ? pool.filter((w) => matchesProject(w, trusted)) : []
  const trustedClones: WorkspaceEntry[] = []
  if (trusted.size > 0 && trustedMatches.length === 0) {
    for (const proj of trusted) {
      const clonePath = findLocalCloneForProject(workspaces, proj)
      if (clonePath && !trustedClones.some((w) => w.path === clonePath)) trustedClones.push(discoveredEntry(clonePath))
    }
  }
  if (trustedClones.length === 1) {
    return { workspacePath: trustedClones[0].path, activeBranch, key, ambiguous: false, resolvedBy: 'discovered', candidates: [] }
  }

  const byProject =
    trustedMatches.length > 0
      ? trustedMatches
      : trustedClones.length > 0
        ? trustedClones
        : display.size > 0
          ? pool.filter((w) => matchesProject(w, display))
          : []
  const ruledOut = trusted.size > 0 && trustedMatches.length === 0

  const onBranch = activeBranch != null ? pool.filter((w) => w.branch != null && stripRef(w.branch) === activeBranch) : []
  const named = displayName != null ? pool.filter((w) => w.name === displayName) : []
  const bothNamed = onBranch.filter((w) => named.includes(w))
  const bothProject = onBranch.filter((w) => byProject.includes(w))
  const isDefaultBranchName = displayName != null && (displayName === activeBranch || displayName === 'main' || displayName === 'master')

  // When displayName is just the branch name, bothNamed only lists clones on the default branch.
  const both = isDefaultBranchName
    ? bothProject
    : bothNamed.length === 1
      ? bothNamed
      : bothProject.length > 0
        ? bothProject
        : bothNamed

  // A folder workspace has no branch, so its name is the only signal that can match it.
  const namedFolders = named.filter((w) => w.branch == null)

  const confident = [both, namedFolders, byProject].find((list) => list.length > 0)
  let matches = confident ?? [ruledOut ? [] : onBranch, ruledOut ? [] : named].find((list) => list.length > 0) ?? []

  const weakPick = weak.size > 0 ? matches.find((w) => matchesProject(w, weak)) : undefined
  // Only a guess among default-branch clones may add an unlisted repo, and it never resolves alone.
  let weakClone: WorkspaceEntry | undefined
  if (!weakPick && !confident && !ruledOut && isDefaultBranchName) {
    for (const proj of weak) {
      const clonePath = findLocalCloneForProject(workspaces, proj)
      if (clonePath && !matches.some((w) => w.path === clonePath)) {
        weakClone = discoveredEntry(clonePath)
        matches = [weakClone, ...matches]
        break
      }
    }
  }

  if (matches.length === 0) {
    return { workspacePath: null, activeBranch, key, ambiguous: false, resolvedBy: null, candidates: [] }
  }

  const isFocusedPath = (w: WorkspaceEntry): boolean =>
    focusedPath != null && (w.path === focusedPath || matchesProject(w, new Set([baseName(focusedPath).toLowerCase()])))

  if (matches.length === 1 && !weakClone) {
    return {
      workspacePath: matches[0].path,
      activeBranch,
      key,
      ambiguous: false,
      resolvedBy: isFocusedPath(matches[0]) ? 'terminal' : 'unique',
      candidates: []
    }
  }

  if (focusedPath) {
    const exact = matches.find((w) => w.path === focusedPath)
    if (exact) {
      return { workspacePath: exact.path, activeBranch, key, ambiguous: false, resolvedBy: 'terminal', candidates: [] }
    }
  }

  if (focused && matches.some((w) => w.path === focused.path)) {
    return { workspacePath: focused.path, activeBranch, key, ambiguous: false, resolvedBy: 'terminal', candidates: [] }
  }

  if (focusedPath) {
    const byFocusedProject = matches.filter(isFocusedPath)
    if (byFocusedProject.length === 1) {
      return { workspacePath: byFocusedProject[0].path, activeBranch, key, ambiguous: false, resolvedBy: 'terminal', candidates: [] }
    }
  }

  // A hint, a pick, or a weak signal is a guess about which workspace is focused, so the picker stays up to correct it.
  const labels = candidateLabels(matches.map((w) => w.path))
  const candidates = matches.map((w, i) => ({ path: w.path, name: labels[i] }))
  const hinted = hintPath ? matches.find((w) => w.path === hintPath) : undefined
  if (hinted) {
    return { workspacePath: hinted.path, activeBranch, key, ambiguous: true, resolvedBy: 'hint', candidates }
  }
  const picked = matches.find((w) => w.path === choices.get(key))
  return {
    workspacePath: (picked ?? weakPick ?? weakClone ?? matches[0]).path,
    activeBranch,
    key,
    ambiguous: true,
    resolvedBy: picked ? 'pick' : null,
    candidates
  }
}

function recordTerminalOwner(state: WorkerState, payload: unknown): void {
  const event = payload as { workspaceId?: unknown; workspaceListId?: unknown; terminalId?: unknown } | null
  const workspaceId = typeof event?.workspaceListId === 'string' && event.workspaceListId.length > 0
    ? event.workspaceListId
    : event?.workspaceId
  if (typeof workspaceId === 'string' && typeof event?.terminalId === 'string' && event.terminalId.length > 0) {
    rememberBounded(state.terminalOwners, event.terminalId, workspaceId)
  }
}

function focusKey(context: FocusedContext | null): string {
  const ids = (Array.isArray(context?.terminals) ? context.terminals : [])
    .map((t) => (typeof t?.id === 'string' ? t.id : ''))
    .sort()
  return JSON.stringify([context?.workspaceId ?? null, context?.branch ?? null, context?.displayName ?? null, ids])
}

/** The workspace a focused terminal belongs to, when agent events have tied its terminal to one. */
function focusedWorkspace(
  context: FocusedContext | null,
  workspaces: WorkspaceEntry[],
  terminalOwners: Map<string, string>
): WorkspaceEntry | null {
  for (const terminal of context?.terminals ?? []) {
    const id = typeof terminal?.id === 'string' ? terminal.id : null
    const workspaceId = id ? terminalOwners.get(id) : undefined
    if (!workspaceId) continue
    const workspace = workspaces.find((w) => w.id === workspaceId)
    if (workspace) return workspace
  }
  return null
}

export async function collectRepoContext(
  orca: OrcaWorkerApi,
  state: WorkerState = createWorkerState(),
  options: { hintPath?: string | null } = {}
): Promise<RepoContext> {
  const requestedAt = Math.max(Date.now(), state.lastRequestedAt + 1)
  state.lastRequestedAt = requestedAt
  let workspacePath: string | null = null
  let activeBranch: string | null = null
  let contextCandidates: RepoCandidate[] | undefined
  let ambiguous = false
  let resolvedBy: ResolvedBy = null
  let startFocus: string | null = null
  let resolveError: string | null = null
  const hintPath = typeof options.hintPath === 'string' && options.hintPath.length > 0 ? options.hintPath : null

  try {
    const context = await orca.host.call('workspace.readContext')
    startFocus = focusKey(context)
    if (context?.branch) activeBranch = stripRef(context.branch)
    const list = await orca.host.call('workspace.list')
    const workspaces = (list?.workspaces ?? []) as WorkspaceEntry[]
    let resolution = resolveWorkspace(context, workspaces, state.sessionChoices, state.terminalOwners)
    if (resolution.ambiguous) {
      let focusedPath: string | null = null
      const focusedTerminalIds = (Array.isArray(context?.terminals) ? context.terminals : [])
        .map((t) => (typeof t?.id === 'string' ? t.id : ''))
        .filter(Boolean)
      for (const id of focusedTerminalIds.slice(0, 3)) {
        focusedPath = await lookupFocusedPath(state, id)
        if (focusedPath) break
      }
      const remoteProject =
        !focusedPath && focusedTerminalIds.length === 0 ? await lookupActiveRemoteProject(state, activeBranch) : null
      await pruneChoices(orca, state)
      resolution = resolveWorkspace(
        context,
        workspaces,
        await readChoices(orca, state),
        state.terminalOwners,
        focusedPath,
        hintPath,
        remoteProject
      )
      contextCandidates = resolution.candidates
    }
    workspacePath = resolution.workspacePath
    ambiguous = resolution.ambiguous
    resolvedBy = resolution.resolvedBy
  } catch (err: any) {
    resolveError = `Could not read Orca workspaces: ${err?.message || String(err)}`
    console.error('git-issues: could not resolve the focused workspace:', err?.message || String(err))
  }

  let branches: GitBranch[] = []
  let branchesError: string | null = null
  let detectedHead: string | null = null
  let repoSlug: string | null = null
  let issues: GitIssue[] = []
  let pullRequests: GitPullRequest[] = []
  let issuesError: string | null = null
  let prsError: string | null = null

  if (!workspacePath) {
    const noWorkspace = resolveError ?? 'No local workspace matches the focused workspace'
    branchesError = noWorkspace
    issuesError = noWorkspace
    prsError = noWorkspace
  } else {
    const cwd = workspacePath
    try {
      const { stdout } = await exec(
        'git',
        ['branch', '--list', '--format=%(refname:short)|%(HEAD)|%(upstream:short)|%(subject)|%(committerdate:iso)'],
        { cwd, env: EXEC_ENV }
      )
      const parsed = parseGitBranches(stdout)
      branches = parsed.branches
      detectedHead = parsed.currentBranch
    } catch (err: any) {
      branchesError = `Git branch error: ${err?.message || String(err)}`
    }

    try {
      const { stdout } = await exec('git', ['remote', 'get-url', 'origin'], { cwd, env: EXEC_ENV })
      repoSlug = parseGitRemote(stdout)
    } catch {
      // No git remote origin
    }

    if (repoSlug) {
      const [issuesResult, prsResult] = await Promise.all([
        fetchGitHubIssues(repoSlug, cwd),
        fetchPullRequests(repoSlug, cwd)
      ])
      issues = issuesResult.issues
      if (issuesResult.error) issuesError = issuesResult.error
      pullRequests = prsResult.pullRequests
      if (prsResult.error) prsError = prsResult.error
    } else {
      issuesError = 'No GitHub remote origin found for this workspace'
      prsError = 'No GitHub remote origin found for this workspace'
    }
  }

  const currentBranch = detectedHead ?? activeBranch

  let focusMoved = true
  if (startFocus !== null) {
    try {
      focusMoved = focusKey(await orca.host.call('workspace.readContext')) !== startFocus
    } catch {
      // unreadable now, so this context cannot vouch for the current focus
    }
  }

  const result: RepoContext = {
    repoSlug,
    currentBranch,
    workspacePath,
    issues,
    pullRequests,
    branches,
    issuesError,
    prsError,
    branchesError,
    fetchedAt: Date.now(),
    requestedAt,
    workerEpoch: state.epoch,
    ambiguous,
    candidates: contextCandidates,
    resolvedBy,
    focusMoved
  }

  return result
}

/** Inert in production; tests hold a collect at the publish window to stage an interleaving. */
export const testHooks: {
  beforePublish: ((context: RepoContext) => Promise<void>) | null
  afterChoicesRead: (() => Promise<void>) | null
  execOrca: ((cli: string, args: string[]) => Promise<{ stdout: string }>) | null
  execGh: ((args: string[]) => Promise<{ stdout: string }>) | null
  fetch: ((url: string, init?: RequestInit) => Promise<Response>) | null
  cloneRoots: string[] | null
} = { beforePublish: null, afterChoicesRead: null, execOrca: null, execGh: null, fetch: null, cloneRoots: null }

async function publish(orca: OrcaWorkerApi, state: WorkerState, context: RepoContext): Promise<RepoContext> {
  if (testHooks.beforePublish) await testHooks.beforePublish(context)
  const serialized = JSON.stringify(context)
  const sanitized: RepoContext = JSON.parse(serialized)
  if (context.requestedAt < state.latestPostedRequestedAt) return sanitized
  state.latestPostedRequestedAt = context.requestedAt
  try {
    await orca.storage.set(STORAGE_KEY, JSON.parse(serialized))
  } catch {
    // storage cache save is non-blocking
  }
  orca.panels.post('repo.changed', sanitized)
  return sanitized
}

export default function activate(orca: OrcaWorkerApi): void {
  const state = createWorkerState()

  orca.panels.handle('repo.getContext', async (input: { hintPath?: unknown } | undefined) => {
    const hintPath = typeof input?.hintPath === 'string' ? input.hintPath : null
    const context = await collectRepoContext(orca, state, { hintPath })
    return publish(orca, state, context)
  })

  orca.panels.handle('repo.chooseWorkspace', async (input: { path?: string }) => {
    const path = typeof input?.path === 'string' ? input.path : null
    if (path) {
      try {
        const context = await orca.host.call('workspace.readContext')
        const list = await orca.host.call('workspace.list')
        const resolution = resolveWorkspace(context, (list?.workspaces ?? []) as WorkspaceEntry[], state.sessionChoices, state.terminalOwners)
        if (resolution.ambiguous && resolution.candidates.some((c) => c.path === path)) {
          state.sessionChoices.set(resolution.key, path)
          await updateStoredChoices(orca, state, (choices) => {
            choices.set(resolution.key, path)
            return true
          })
        }
      } catch (err: any) {
        console.error('git-issues: could not persist workspace pick:', err?.message || String(err))
      }
    }
    const fresh = await collectRepoContext(orca, state)
    return publish(orca, state, fresh)
  })

  orca.events.on('agent.status.changed', (payload: unknown) => {
    recordTerminalOwner(state, payload)
  })

  // Whenever focused workspace or terminals change in Orca, refresh
  orca.events.on('workspace.changed', async () => {
    try {
      const context = await collectRepoContext(orca, state)
      await publish(orca, state, context)
    } catch {
      // ignore background refresh errors
    }
  })
}
