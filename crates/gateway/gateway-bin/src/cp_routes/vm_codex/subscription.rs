//! Subscription metadata only. Never refresh credentials, modify quota, or
//! change scheduling because a billing endpoint is missing or unavailable.
use super::{
    CpRoutesState, GatewayRole, host_proxy_url_for_vm, is_local_egress_proxy, record_grant,
};
use serde_json::{Value, json};
use std::time::Duration;
use vm2_sched_helpers::panel::slots::summary::{codex_account_id, normalize_subscription_until};
use vm2_slot::jscompat_local::json::{JsObject, JsValue};
use vm2_slot::json_bridge::{from_serde, to_serde};
use vm2_slot::vm_file::Patch;
use vm2_store::jscompat_local::parse_date_ms;

const SUBSCRIPTIONS: &str = "https://chatgpt.com/backend-api/subscriptions";
const ACCOUNTS: &str = "https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27";
const TTL_MS: i64 = 12 * 60 * 60 * 1000;

fn due(vm: &Value, now: i64) -> bool {
    let cx = &vm["codex"];
    let Some(id) = codex_account_id(cx) else {
        return false;
    };
    if vm["status"] != "running"
        || vm2_hostports::host::node_id(vm).is_some()
        || !vm2_schedcfg::codex::is_codex_vm(vm)
    {
        return false;
    }
    let snap = &cx["subscription_snapshot"];
    if snap["account_id"] != id {
        return true;
    }
    let Some(checked) = snap["checked_at_ms"].as_i64() else {
        return true;
    };
    let Some(end) = snap["active_until"].as_str().and_then(parse_date_ms) else {
        return true;
    };
    // Recheck at the period boundary even if the previous reading is recent.
    !(0..TTL_MS).contains(&now.saturating_sub(checked)) || (checked < end && end <= now)
}

fn direct_until(body: &Value, id: &str) -> Option<String> {
    // `id` is the subscription ID, not the account ID.
    if body.get("account_id").is_some_and(|v| v != id) {
        return None;
    }
    normalize_subscription_until(body.get("active_until")?.as_str()?)
}

fn entitlement_until(body: &Value, id: &str) -> Option<String> {
    // An org, a default workspace and the personal account may all differ.
    body.get("accounts")?
        .as_object()?
        .iter()
        .find_map(|(key, row)| {
            let account = &row["account"];
            let owner = account
                .get("account_id")
                .map_or(Some(key.as_str()), Value::as_str)?;
            if owner != id
                || [row, account].iter().any(|obj| {
                    ["deactivated", "is_deactivated", "disabled", "is_disabled"]
                        .iter()
                        .any(|k| obj[*k] == true)
                })
            {
                return None;
            }
            normalize_subscription_until(row.pointer("/entitlement/expires_at")?.as_str()?)
        })
}

async fn get(request: reqwest::RequestBuilder, access: &str) -> Option<Value> {
    let mut res = request
        .bearer_auth(access)
        .header("Accept", "application/json")
        .header("Origin", "https://chatgpt.com")
        .header("Referer", "https://chatgpt.com/")
        .send()
        .await
        .ok()?;
    if !res.status().is_success() {
        return None;
    }
    let mut body = Vec::new();
    while let Some(chunk) = res.chunk().await.ok()? {
        if body.len() + chunk.len() > 1_048_576 {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).ok()
}

async fn lookup(client: &reqwest::Client, access: &str, id: &str) -> Option<String> {
    let request = client.get(SUBSCRIPTIONS).query(&[("account_id", id)]);
    if let Some(body) = get(request, access).await
        && let Some(until) = direct_until(&body, id)
    {
        return Some(until);
    }
    entitlement_until(&get(client.get(ACCOUNTS), access).await?, id)
}

fn save(
    rec: &mut JsObject,
    grant: &scheduler_proto::CodexGrant,
    id: &str,
    until: &str,
    now: i64,
) -> Patch {
    // Check the current record under VmStore's write lock, not the one read
    // before the HTTP request. In particular account_id-only slots have no hash.
    if record_grant(rec) != *grant {
        return Patch::Skip;
    }
    let Some(cx) = rec.get_mut("codex") else {
        return Patch::Skip;
    };
    if codex_account_id(&to_serde(cx)) != Some(id) {
        return Patch::Skip;
    }
    let JsValue::Object(cx) = cx else {
        return Patch::Skip;
    };
    cx.set(
        "subscription_snapshot",
        from_serde(&json!({
            "account_id":id, "active_until":until, "checked_at_ms":now,
        })),
    );
    Patch::Mutated
}

fn leader(cp: &CpRoutesState) -> bool {
    cp.handover.role() == GatewayRole::Leader && !cp.handover.is_shutting_down()
}

pub(crate) async fn refresh_due(cp: &CpRoutesState) {
    if !leader(cp) || super::effective_chatgpt_usage_url() != super::CHATGPT_USAGE_URL {
        return;
    }
    let dir = cp.vm_store.vms_dir();
    let ids = tokio::task::spawn_blocking(move || vm2_slot::vm_file::list_slot_ids(&dir))
        .await
        .unwrap_or_default();
    // One request at a time, off both the panel and quota/inference paths.
    for vm_id in ids {
        if !leader(cp) {
            break;
        }
        let Ok(Some(rec)) = cp.vm_store.read(&vm_id) else {
            continue;
        };
        let vm = to_serde(&JsValue::Object(rec));
        let now = CpRoutesState::now_ms();
        if !due(&vm, now) || vm["id"] != vm_id {
            continue;
        }
        let Some(id) = codex_account_id(&vm["codex"]) else {
            continue;
        };
        let Some(row) = super::active_codex_credential(&cp.project_root.join("vms"), &vm_id, id)
        else {
            continue;
        };
        let Some(access) = row["access_token"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        if super::decode_openai_jwt_claims(access)
            .0
            .is_some_and(|claim| claim != id)
        {
            continue;
        }
        let proxy = host_proxy_url_for_vm(&vm);
        if proxy.is_none() && !is_local_egress_proxy(vm.get("proxy")) {
            continue;
        }
        let Ok(client) = cp.build_http_client(proxy.as_deref(), Duration::from_secs(10)) else {
            continue;
        };
        if let Some(until) = lookup(&client, access, id).await {
            let grant = super::refresh_grant(&vm);
            let lock = cp.codex_per_slot_refresher.slot_lock(&vm_id);
            let _guard = lock.lock().await;
            if !leader(cp) {
                break;
            }
            let mut changed = false;
            let result = cp.vm_store.patch(&vm_id, |rec| {
                let patch = save(rec, &grant, id, &until, now);
                changed = matches!(patch, Patch::Mutated);
                patch
            });
            if result.is_ok() && changed {
                cp.notify_topology_resync("codex_subscription_updated", &["vms"]);
            } else if result.is_err() {
                tracing::warn!(vm_id, "failed to save Codex subscription metadata");
            }
        } else {
            tracing::debug!(
                vm_id,
                "Codex subscription unavailable; keeping last known period"
            );
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vm2_slot::json_bridge::{obj_to_serde, object_from_serde};
    const UNTIL: &str = "2027-01-20T03:24:14.000Z";

    #[test]
    fn period_is_not_a_token_expiry_or_another_workspaces_entitlement() {
        assert_eq!(
            direct_until(
                &json!({"id":"sub_1", "active_until":"2027-01-20T11:24:14+08:00"}),
                "a"
            )
            .as_deref(),
            Some(UNTIL)
        );
        for invalid in [
            json!({"account_id":"b","active_until":UNTIL}),
            json!({"expires_at":UNTIL}),
            json!({"active_until":"2026-02-30T00:00:00Z"}),
        ] {
            assert!(direct_until(&invalid, "a").is_none());
        }
        let accounts = json!({"accounts":{
            "a":{"account":{"account_id":"team"},"entitlement":{"expires_at":UNTIL}},
            "default":{"account":{"account_id":"personal"},"entitlement":{"expires_at":UNTIL}},
            "disabled":{"account":{"is_deactivated":true},"entitlement":{"expires_at":UNTIL}}
        }});
        assert!(entitlement_until(&accounts, "a").is_none());
        assert!(entitlement_until(&accounts, "disabled").is_none());
        assert_eq!(
            entitlement_until(&accounts, "personal").as_deref(),
            Some(UNTIL)
        );
    }

    #[test]
    fn snapshot_is_grant_bound_and_due_at_renewal() {
        let mut vm = json!({"id":"vm-01","platform":"openai","status":"running","codex":{"chatgpt_account_id":"a","_token_version":1},"subscription_expires_at":"2027-01-05"});
        let end = parse_date_ms(UNTIL).unwrap();
        let now = end - 100;
        let grant = super::super::refresh_grant(&vm);
        assert!(due(&vm, now));
        let mut rec = object_from_serde(&vm).unwrap();
        assert!(matches!(
            save(&mut rec, &grant, "a", UNTIL, now),
            Patch::Mutated
        ));
        vm = Value::Object(obj_to_serde(&rec));
        assert_eq!(vm["subscription_expires_at"], "2027-01-05");
        assert!(!due(&vm, now));
        assert!(due(&vm, end));
        vm["codex"]["_token_version"] = json!(2);
        let mut rebound = object_from_serde(&vm).unwrap();
        assert!(matches!(
            save(&mut rebound, &grant, "a", UNTIL, end),
            Patch::Skip
        ));
        vm["codex"]["chatgpt_account_id"] = json!("b");
        assert!(due(&vm, now));
        vm["status"] = json!("paused");
        assert!(!due(&vm, now));
    }
}
