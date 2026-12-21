import { type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { VmDetailCard } from './vm-detail-card'
import { VmRowDetail } from './vm-row-detail'

vi.mock('./vm-actions-context', () => ({ useVmActions: () => ({}) }))
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children?: ReactNode }) => <a>{children}</a>,
}))
vi.mock('@/components/ui/dialog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/dialog')>()),
  DialogContent: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

const vm = { id: 'vm-01', today_cost: 1.25, today_requests: 3 } as Vm

function render(node: ReactNode) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>
  )
}

async function renderLoaded(node: ReactNode) {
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
    <QueryClientProvider client={client}>{node}</QueryClientProvider>
  )
}

describe('VM card today cost wording', () => {
  it('names Shanghai-calendar spend as Beijing time', async () => {
    const card = render(<VmDetailCard vm={vm} onOpenChange={() => undefined} />)
    const row = await renderLoaded(
      <VmRowDetail
        vm={vm}
        now={0}
        onOpenDetail={() => undefined}
        id='vm-row-detail-vm-01'
      />
    )

    for (const html of [card, row]) {
      expect(html).toContain('今日 · 北京时间')
      expect(html).toContain('$1.25')
    }
    expect(card).toContain('7 天窗口请求')
    expect(card).toContain('7 天窗口 · 成功 / 失败')
    expect(card).not.toContain('7D 请求')
    expect(card).not.toContain('7D 窗口')
    expect(row).toContain('近 7 天')
    expect(row).toContain('7 天额度窗口')
    expect(row).toContain('7 天额度窗口 · 成功 / 失败')
    expect(row).toContain('每请求 · 7 天额度窗口')
    expect(row).not.toContain('>7D</button>')
    expect(row).not.toContain('7D 成功 / 失败')
    expect(row).not.toContain('每请求 · 7D')
    expect(row).toContain('有请求的时间段')
    expect(row).toContain('1 段 · 每段 30 分钟')
    expect(row).not.toContain('有请求时长')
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
    const renderCard = (slot: Vm) =>
      render(<VmDetailCard vm={slot} onOpenChange={() => undefined} />)
    const card = renderCard({ ...codex, quota_updated_at: sample })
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
    const legacy = renderCard(codex)
    expect(legacy).toContain(worker)
    expect(legacy).not.toContain(expires)
    expect(legacy).not.toContain(refreshed)
  })

  it('shows account lifetime cost and tokens while keeping seven-day requests', () => {
    const html = render(
      <VmDetailCard
        vm={{ ...vm, lifetime_usage: { cost: 72.3, tokens: 950 } }}
        onOpenChange={() => undefined}
      />
    )
    expect(html).toContain('全生命周期总消耗')
    expect(html).toContain('$72.30')
    expect(html).toContain('950 tok · 账号总计')
    expect(html).toContain('7 天窗口请求')
  })
})
