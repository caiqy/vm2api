import type { Vm } from '@/types/panel-vm'
import { expiresAtToMs, fmtExpiresAt } from '@/lib/format'
import { credentialRefreshMs } from '@/lib/vm-status'
import type { ProbeCheck } from './probe-status'

function quotaSampleMs(vm: Vm, acc: Record<string, unknown>) {
  // 新面板明确返回 null 时没有样本，不能用探测时间替代。
  if ('quota_updated_at' in vm) return expiresAtToMs(vm.quota_updated_at)

  const observations = vm.quota_observations
  let sampledAt = expiresAtToMs(observations?.official?.updated_at)
  for (const key of ['5h', '7d'] as const) {
    sampledAt = Math.max(
      sampledAt,
      expiresAtToMs(observations?.official?.[key]?.sampled_at),
      expiresAtToMs(observations?.passive?.[key]?.sampled_at)
    )
  }
  const probes: (ProbeCheck | null | undefined)[] = [
    acc.last_probe_check as ProbeCheck | undefined,
    vm.last_probe_check,
    acc.last_probe as ProbeCheck | undefined,
    vm.last_probe,
  ]
  for (const probe of probes) {
    if (!probe || probe.ok === false || probe.error) continue
    if (
      probe.via === 'passive-headers' ||
      probe.source === 'messages-headers'
    ) {
      // at 是读取缓存的时间，只有 data_at 才是用量样本的时间。
      sampledAt = Math.max(sampledAt, expiresAtToMs(probe.data_at))
    } else if (probe.ok === true) {
      sampledAt = Math.max(
        sampledAt,
        expiresAtToMs(probe.at) || expiresAtToMs(probe.probed_at)
      )
    }
  }
  return sampledAt
}

export function codexAccountTimes(
  vm: Vm,
  acc: Record<string, unknown> = {},
  lifecycle = vm.credential_lifecycle
) {
  return [
    {
      label: '凭证刷新',
      value: fmtExpiresAt(credentialRefreshMs(vm, lifecycle)),
    },
    { label: '额度采样', value: fmtExpiresAt(quotaSampleMs(vm, acc)) },
  ]
}
