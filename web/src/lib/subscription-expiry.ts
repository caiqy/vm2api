import type { Vm } from '@/types/panel-vm'
import { expiresAtToMs } from '@/lib/format'
import { isCodexVm } from '@/lib/vm-kind'

export type SubscriptionExpirySource = NonNullable<
  Vm['subscription_expires_source']
>
const SOURCE_LABELS = {
  manual: '手工登记',
  openai: 'OpenAI 订阅接口',
  oauth: 'OAuth id_token',
} as const
export type SubscriptionExpiryTone = 'muted' | 'caution' | 'warn' | 'bad'

export type SubscriptionExpiryReadout = {
  ms: number
  raw: string
  source: SubscriptionExpirySource
  sourceLabel: string
  dateText: string
  shortDate: string
  badgeText: string
  detailText: string
  title: string
  tone: SubscriptionExpiryTone
  daysLeft: number | null
  staleOauthCycle: boolean
}

const DAY_MS = 86_400_000
const WARN_DAYS = 7
const NEAR_DAYS = 3
const CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function formatLocalCalendarDate(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

export function shiftCalendarDate(baseDate: string, days: number): string {
  const match = CALENDAR_DATE_RE.exec(baseDate.trim())
  const base = match
    ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
    : new Date()
  const shifted = new Date(
    base.getFullYear(),
    base.getMonth(),
    base.getDate() + days
  )
  return formatLocalCalendarDate(shifted)
}

function parseSubscriptionExpiryMs(
  raw: string
): { ms: number; dateText: string; year: number; monthDay: string } | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const dateMatch = CALENDAR_DATE_RE.exec(trimmed)
  if (dateMatch) {
    const y = Number(dateMatch[1])
    const m = Number(dateMatch[2])
    const d = Number(dateMatch[3])
    const localEnd = new Date(y, m - 1, d, 23, 59, 59, 999)
    if (
      !Number.isFinite(localEnd.getTime()) ||
      localEnd.getFullYear() !== y ||
      localEnd.getMonth() !== m - 1 ||
      localEnd.getDate() !== d
    ) {
      return null
    }
    return {
      ms: localEnd.getTime(),
      dateText: trimmed,
      year: y,
      monthDay: `${pad2(m)}-${pad2(d)}`,
    }
  }
  const ms = expiresAtToMs(trimmed)
  if (!ms) return null
  const date = new Date(ms)
  if (!Number.isFinite(date.getTime())) return null
  return {
    ms,
    dateText: formatLocalCalendarDate(date),
    year: date.getFullYear(),
    monthDay: `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`,
  }
}

function rawSubscriptionExpiryOf(
  vm: Vm
): { raw: string; source: SubscriptionExpirySource } | null {
  const unified = String(vm.subscription_expires_at || '').trim()
  if (unified) {
    const source =
      vm.subscription_expires_source ??
      (isCodexVm(vm) && !vm.gemini ? 'oauth' : 'manual')
    return { raw: unified, source }
  }
  if (isCodexVm(vm) && !vm.gemini) {
    const legacy = String(vm.chatgpt_subscription_active_until || '').trim()
    if (legacy) return { raw: legacy, source: 'oauth' }
  }
  return null
}

/**
 * Resolve unified subscription expiry metadata for list badges, rack cards,
 * sorting, and detail views. Returns `null` when no subscription expiry is known.
 */
export function resolveSubscriptionExpiry(
  vm: Vm,
  now = Date.now()
): SubscriptionExpiryReadout | null {
  const entry = rawSubscriptionExpiryOf(vm)
  if (!entry) return null
  const parsed = parseSubscriptionExpiryMs(entry.raw)
  if (!parsed) return null

  const { ms, dateText, year, monthDay } = parsed
  const nowYear = new Date(now).getFullYear()
  const shortDate =
    year === nowYear ? monthDay : `${String(year).slice(-2)}-${monthDay}`
  const sourceLabel = SOURCE_LABELS[entry.source]
  const common = { ...entry, ms, dateText, shortDate, sourceLabel }

  if (ms <= now) {
    // Neither the cached plan type nor the health of a token proves renewal.
    if (entry.source === 'oauth' && isCodexVm(vm) && !vm.gemini) {
      return {
        ...common,
        badgeText: `${shortDate} · 待核实`,
        detailText: `${dateText}（旧周期，续期情况待核实）`,
        title: `${sourceLabel} 记录的是旧订阅周期（${dateText}），无法确认是否续期。请核对 OpenAI 订阅信息。`,
        tone: 'caution',
        daysLeft: null,
        staleOauthCycle: true,
      }
    }
    return {
      ...common,
      badgeText: `${shortDate} · 已到期`,
      detailText: `${dateText} · 已到期`,
      title:
        entry.source === 'manual'
          ? `${sourceLabel}订阅到期：${dateText}（已到期）`
          : `${sourceLabel}：${dateText}（已到期，非 Access Token 或额度重置时间）`,
      tone: 'bad',
      daysLeft: 0,
      staleOauthCycle: false,
    }
  }

  const daysLeft = Math.max(1, Math.ceil((ms - now) / DAY_MS))
  const tone: SubscriptionExpiryTone =
    daysLeft <= NEAR_DAYS ? 'bad' : daysLeft <= WARN_DAYS ? 'warn' : 'muted'

  return {
    ...common,
    badgeText: `${shortDate} · ${daysLeft}d`,
    detailText: `${dateText}（剩 ${daysLeft} 天）`,
    title:
      entry.source === 'manual'
        ? `${sourceLabel}订阅到期：${dateText}（剩余 ${daysLeft} 天）`
        : `${sourceLabel}：${dateText}（剩余 ${daysLeft} 天，非 Access Token 或额度重置时间）`,
    tone,
    daysLeft,
    staleOauthCycle: false,
  }
}

export function subscriptionSortKey(vm: Vm, now = Date.now()): number | null {
  return resolveSubscriptionExpiry(vm, now)?.ms ?? null
}

export function subscriptionDateInputValue(vm: Vm | null | undefined): string {
  if (!vm) return ''
  const entry = rawSubscriptionExpiryOf(vm)
  if (!entry) return ''
  return parseSubscriptionExpiryMs(entry.raw)?.dateText ?? ''
}
