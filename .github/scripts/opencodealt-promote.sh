#!/usr/bin/env bash
# Fork-only stable release promotion (#317). The workflow supplies a read-only GH_TOKEN.
# STABLE_TOKEN has release-write access and is available only in the protected environment.
set -euo pipefail

summary="${GITHUB_STEP_SUMMARY:-/dev/null}"

say() { printf "%s\n" "$1" | tee -a "$summary"; }
fail() { say "FAIL: $1"; exit 1; }

[[ ${GITHUB_EVENT_NAME:-} == workflow_dispatch && ${GITHUB_REF:-} == refs/heads/dev ]] ||
  fail "Stable release changes require a manual dispatch from dev."
[[ ${REPO:-} == "Alter-Igor/opencode" ]] || fail "This workflow is limited to the opencodealt fork."
[[ ${TAG:-} =~ ^opencodealt-v[0-9]+\.[0-9]+\.[0-9]+[+a-zA-Z0-9.-]*-alt\.[0-9]+$ ]] || fail "Supply an exact opencodealt release tag."
[[ ${EXPECTED_SHA:-} =~ ^[0-9a-f]{40}$ ]] || fail "Supply the full lowercase commit SHA."
case "${OPERATION:-}" in promote|rollback) ;; *) fail "Choose promote or rollback." ;; esac
case "${DRY_RUN:=1}" in 0|1) ;; *) fail "Invalid dry-run value." ;; esac
[[ -n ${GH_TOKEN:-} ]] || fail "Read-only workflow token is unavailable."

tag_commit() {
  local object type sha depth
  object="$(gh api "repos/$REPO/git/ref/tags/$1" --jq '.object | [.type,.sha] | @tsv')" || return 1
  for ((depth=0; depth<8; depth++)); do
    IFS=$'\t' read -r type sha <<< "$object"
    [[ $sha =~ ^[0-9a-f]{40}$ ]] || return 1
    if [[ $type == commit ]]; then
      printf "%s\n" "$sha"
      return
    fi
    [[ $type == tag ]] || return 1
    object="$(gh api "repos/$REPO/git/tags/$sha" --jq '.object | [.type,.sha] | @tsv')" || return 1
  done
  return 1
}

# No write credential or previous run approval may substitute for the current human decision.
if [[ $DRY_RUN == 0 ]]; then
  [[ ${GITHUB_RUN_ATTEMPT:-} == 1 && ${GITHUB_RUN_ID:-} =~ ^[0-9]+$ ]] ||
    fail "Open a fresh workflow dispatch for a stable release change."
  [[ -n ${STABLE_TOKEN:-} ]] || fail "The protected environment release credential is unavailable."
  environment_id="$(gh api "repos/$REPO/environments/opencodealt-stable" --jq '
    select(any(.protection_rules[]?; .type == "required_reviewers" and ((.reviewers // []) | length > 0))) | .id
  ')" || fail "Cannot verify the protected opencodealt-stable environment."
  [[ $environment_id =~ ^[0-9]+$ ]] || fail "Configure required reviewers on opencodealt-stable before promotion."
  approved="$(gh api "repos/$REPO/actions/runs/$GITHUB_RUN_ID/approvals" --jq "
    any(.[]; .state == \"approved\" and .user.type == \"User\" and any(.environments[]?; .id == $environment_id))
  ")" || fail "Cannot read approval history for this workflow run."
  [[ $approved == true ]] || fail "This workflow run has no recorded human approval for opencodealt-stable."
fi

candidate_sha="$(tag_commit "$TAG")" || fail "Unable to resolve the requested Git tag to a commit."
[[ $candidate_sha == "$EXPECTED_SHA" ]] || fail "$TAG resolves to $candidate_sha instead of $EXPECTED_SHA."
candidate="$(gh api "repos/$REPO/releases/tags/$TAG" --jq '[.id,.tag_name,.draft,.prerelease,.published_at] | @tsv')" ||
  fail "No GitHub release found for the requested tag."
IFS=$'\t' read -r release_id release_tag draft prerelease published <<< "$candidate"
[[ $release_id =~ ^[0-9]+$ && $release_tag == "$TAG" && $draft == false && -n $published ]] ||
  fail "The target must be a published opencodealt release."

stable="$(gh api "repos/$REPO/releases/latest" --jq .tag_name)" || fail "Cannot read the current stable release."
[[ $stable =~ ^opencodealt-v[0-9]+\.[0-9]+\.[0-9]+[+a-zA-Z0-9.-]*-alt\.[0-9]+$ ]] ||
  fail "The current Latest tag is not an opencodealt release."
if [[ $stable == "$TAG" ]]; then
  say "$TAG ($EXPECTED_SHA) is already stable."
  exit 0
fi
stable_sha="$(tag_commit "$stable")" || fail "Cannot resolve the current stable tag."
comparison="$(gh api "repos/$REPO/compare/$stable_sha...$EXPECTED_SHA" --jq .status)" ||
  fail "Cannot compare the requested commit with stable."
newer="$(printf "%s\n%s\n" "$stable" "$TAG" | sort -V | tail -n 1)"

if [[ $OPERATION == promote ]]; then
  [[ $prerelease == true && $newer == "$TAG" && ($comparison == ahead || $comparison == identical) ]] ||
    fail "Promotion requires a newer edge release on the stable history. Use rollback for an older stable release."
  holds="$(gh issue list --repo "$REPO" --label release-hold --state open --json number --jq length)" ||
    fail "Cannot check release-hold issues."
  [[ $holds == 0 ]] || fail "Open release-hold issues block promotion."
  published_at="$(date -u -d "$published" +%s)" || fail "Invalid publish date for the edge release."
  (( $(date -u +%s) - published_at >= 3 * 24 * 60 * 60 )) ||
    fail "The selected edge release must soak for at least three days."
else
  [[ $prerelease == false && $newer == "$stable" && ($comparison == behind || $comparison == identical) ]] ||
    fail "Rollback requires an older published stable release on the stable history."
fi

if [[ $DRY_RUN == 1 ]]; then
  say "DRY RUN: $OPERATION $TAG ($EXPECTED_SHA) to stable. Current stable is $stable ($stable_sha)."
  exit 0
fi

# Recheck the identities at the mutation boundary. The write targets the release ID, never a branch or a moving selection.
[[ "$(tag_commit "$TAG")" == "$EXPECTED_SHA" ]] || fail "The target tag changed before promotion."
[[ "$(gh api "repos/$REPO/releases/latest" --jq .tag_name)" == "$stable" ]] ||
  fail "Stable changed while preparing this release. Recheck the target and dispatch again."
[[ "$(gh api "repos/$REPO/releases/$release_id" --jq '[.tag_name,.draft,.prerelease] | @tsv')" == "$TAG"$'\t'"false"$'\t'"$prerelease" ]] ||
  fail "The target release changed before promotion."
GH_TOKEN="$STABLE_TOKEN" gh api --method PATCH "repos/$REPO/releases/$release_id" -F prerelease=false -f make_latest=true --silent
now="$(gh api "repos/$REPO/releases/latest" --jq .tag_name)" || fail "Cannot verify the new stable release."
[[ $now == "$TAG" && "$(tag_commit "$now")" == "$EXPECTED_SHA" ]] ||
  fail "Latest does not match the approved release tag and SHA. Inspect GitHub before retrying."
say "Verified $OPERATION: stable is $TAG ($EXPECTED_SHA). Previous stable was $stable ($stable_sha)."
