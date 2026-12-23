import { type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { codexAccountTimes } from './codex-account-times'
import { VmDrawerBody } from './vm-drawer'

vi.mock('./vm-actions-context', () => ({ useVmActions: () => ({}) }))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children?: ReactNode }) => <a>{children}</a>,
}))
const vm = { id: 'vm-01', today_cost: 1.25, today_requests: 3 } as Vm

function renderDrawer(slot: Vm) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  client.setQueryData(['panel', 'vm', 'vm-01', 'health', '24h'], {
    range: '24h',
    slot_min: 30,
    start: '2026-11-21T00:00:00.000Z',
    buckets: [[1, 0]],
    top_errors: [],
  })
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <VmDrawerBody vm={slot} now={0} />
    </QueryClientProvider>
  )
}

describe('抽屉里的成本口径', () => {
  it('names Shanghai-calendar spend as Beijing time', () => {
    const html = renderDrawer(vm)
    expect(html).toContain('今日 · 北京时间')
    expect(html).toContain('$1.25')
    expect(html).toContain('近 7 天')
    expect(html).toContain('7 天额度窗口')
    expect(html).toContain('7 天额度窗口 · 成功 / 失败')
    expect(html).toContain('每请求 · 7 天额度窗口')
    expect(html).not.toContain('>7D</button>')
    expect(html).not.toContain('7D 成功 / 失败')
    expect(html).not.toContain('每请求 · 7D')
    expect(html).toContain('有请求的时间段')
    expect(html).toContain('1 段 · 每段 30 分钟')
    expect(html).not.toContain('有请求时长')
  })

  it('keeps Codex quota and credential timestamps independent across panel versions', () => {
    const refresh = Date.parse('2026-12-19T08:00:00Z')
    const sample = '2026-12-19T09:00:00Z'
    const vm = { id: 'codex', platform: 'openai', refreshed_at: refresh }
    const refreshed = new Date(refresh).toLocaleString()
    const sampled = new Date(sample).toLocaleString()
    const values = (slot: Vm) => codexAccountTimes(slot).map((row) => row.value)
    expect(values(vm)).toEqual(['—', '—'])
    for (const quota_updated_at of [sample, Date.parse(sample)]) {
      const slot = {
        ...vm,
        quota_updated_at,
        last_probe: { ok: true, at: '2026-12-19T12:00:00Z' },
      }
      expect(values(slot)).toEqual([refreshed, sampled])
      expect(values({ ...slot, refreshed_at: null })).toEqual(['—', sampled])
      expect(values({ ...slot, quota_updated_at: null })).toEqual([
        refreshed,
        '—',
      ])
    }
    const cached = {
      via: 'passive-headers',
      data_at: sample,
      at: '2026-12-19T12:00:00Z',
    }
    expect(codexAccountTimes(vm, { last_probe: cached })[1]?.value).toBe(
      sampled
    )
  })

  it('shows all four Codex times and uses the worker expiry on legacy panels', () => {
    const codex: Vm = {
      ...vm,
      platform: 'openai',
      has_token: true,
      subscription_expires_source: 'openai',
      subscription_expires_at: '2027-01-15',
      chatgpt_subscription_active_until: '2026-11-15',
      worker_credential: { expires_at: '2026-12-20T01:00:00Z' },
      expires_at: Date.parse('2026-12-30T01:00:00Z'),
      refreshed_at: '2026-12-20T02:00:00Z',
    }
    const sample = Date.parse('2026-12-21T03:00:00Z')
    const card = renderDrawer({ ...codex, quota_updated_at: sample })
    const worker = new Date('2026-12-20T01:00:00Z').toLocaleString()
    const refreshed = new Date('2026-12-20T02:00:00Z').toLocaleString()
    const expires = new Date('2026-12-30T01:00:00Z').toLocaleString()
    expect(card).toContain('订阅到期')
    expect(card).toContain('OpenAI 订阅接口')
    expect(card).toContain('2027-01-15')
    expect(card).not.toContain('2026-11-15')
    expect(card).toContain('Access Token 到期')
    expect(card).toContain(expires)
    expect(card).not.toContain(worker)
    expect(card).toContain('凭证刷新')
    expect(card).toContain(refreshed)
    expect(card).toContain('额度采样')
    expect(card).toContain(new Date(sample).toLocaleString())
    const legacy = renderDrawer(codex)
    expect(legacy).toContain(worker)
    expect(legacy).not.toContain(expires)
    expect(legacy).not.toContain(refreshed)
  })

  it('shows account lifetime cost and tokens next to the seven-day window', () => {
    const html = renderDrawer({
      ...vm,
      lifetime_usage: { cost: 72.3, tokens: 950 },
    })
    expect(html).toMatch(
      /账号总计<\/td><td>[^<]*<\/td><td>950<\/td><td>\$72\.30</
    )
    expect(html).toContain('7 天额度窗口')
  })
})
