#!/usr/bin/env bash
# Actual serialized SDK worker, synthetic SDK only; never provider qualification.
set -euo pipefail
umask 077
source_root=$(realpath -- "${1:?absolute public source worktree required}")
[[ "$source_root" != / && -f "$source_root/risk-fork/sdk-qualification/test/managed-sdk-cleanup.test.mjs" ]]
image='node@sha256:cc20f01f0ea153efb1ec65804424f45637920784bba93874171d228c386fcb5f'
docker image inspect "$image" >/dev/null # Caller explicitly acquires pinned image.
receipt_dir=$(mktemp -d /tmp/rf-managed-sdk.XXXXXXXX)
receipt_dir=$(realpath -- "$receipt_dir")
[[ "$receipt_dir" =~ ^/tmp/rf-managed-sdk\.[A-Za-z0-9]{8}$ ]]
cidfile="$receipt_dir/container.id"
name=$(basename -- "$receipt_dir")
label="agoragentic.risk-fork.managed-sdk-lab=$name"
cleanup() {
  original=$?
  trap - EXIT INT TERM
  cleanup_ok=true
  owned_id=''
  if [[ -f "$cidfile" && ! -L "$cidfile" ]]; then
    owned_id=$(< "$cidfile")
    if [[ "$owned_id" =~ ^[a-f0-9]{64}$ ]]; then
      if actual=$(docker inspect --format '{{.Id}} {{index .Config.Labels "agoragentic.risk-fork.managed-sdk-lab"}}' "$owned_id" 2>/dev/null); then
        if [[ "$actual" == "$owned_id $name" ]]; then
          docker rm -f "$owned_id" >/dev/null || cleanup_ok=false
        else cleanup_ok=false; fi
      fi
      # A concurrent --rm may remove it between inspection and readback.
      # Successful inventory, not a failed inspect alone, proves absence.
      ids=$(docker ps -aq --no-trunc --filter "id=$owned_id") || cleanup_ok=false
      [[ -z "$ids" ]] || cleanup_ok=false
    else cleanup_ok=false; fi
  fi
  remaining=$(docker ps -aq --filter "label=$label") || cleanup_ok=false
  [[ -z "$remaining" ]] || cleanup_ok=false
  if [[ "$(realpath -- "$receipt_dir")" == "$receipt_dir" && "$receipt_dir" =~ ^/tmp/rf-managed-sdk\.[A-Za-z0-9]{8}$ ]]; then
    rm -f -- "$cidfile" || cleanup_ok=false
    rmdir -- "$receipt_dir" || cleanup_ok=false
  else cleanup_ok=false; fi
  printf '{"container_id":"%s","managed_sdk_lab_cleanup_verified":%s,"test_exit":%s,"provider_calls":0,"production_qualified":false}\n' "$owned_id" "$cleanup_ok" "$original"
  [[ "$cleanup_ok" == true ]] || exit 90
  exit "$original"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
existing=$(docker ps -aq --filter "name=^/$name$")
[[ -z "$existing" ]]
timeout --signal=TERM --kill-after=10s 260s docker run --rm --pull never \
  --cidfile "$cidfile" --name "$name" --label "$label" --network none --user 65534:65534 \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  --cpus 1 --memory 1g --memory-swap 1g --pids-limit 128 \
  --tmpfs /tmp:rw,nosuid,nodev,noexec,mode=1777,size=256m \
  --mount "type=bind,src=$source_root,dst=/workspace,readonly" \
  --env TMPDIR=/tmp --env RISK_FORK_MANAGED_SDK_LAB=1 --workdir /workspace \
  --entrypoint timeout "$image" --signal=TERM --kill-after=10s 240s \
  /bin/sh -ec 'umask 077; mkdir /tmp/risk-fork-state; export XDG_STATE_HOME=/tmp/risk-fork-state; exec "$@"' lab \
  node --test --test-reporter=tap --test-concurrency=1 \
  risk-fork/sdk-qualification/test/managed-sdk-cleanup.test.mjs \
  risk-fork/sdk-qualification/test/managed-sdk-creation-execution.test.mjs \
  risk-fork/test/managed-export-creation.test.mjs \
  risk-fork/test/e2b-clean-template-remediation.test.mjs \
  risk-fork/managed-service/test/managed-e2b-recovery.test.mjs
