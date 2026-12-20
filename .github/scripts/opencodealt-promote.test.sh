#!/usr/bin/env bash
# This test uses a temporary fake gh. It never contacts GitHub.
set -euo pipefail

directory="$(mktemp -d)"
assets=(
  "$directory/release/opencodealt-windows-x64.zip"
  "$directory/release/opencodealt-windows-x64.zip.sha256"
  "$directory/release/opencodealt-linux-x64.zip"
  "$directory/release/opencodealt-linux-x64.zip.sha256"
)
trap 'rm -f -- "$directory/gh" "$directory/mutations" "$directory/tag-checked" "$directory/summary" "${assets[@]}"; rmdir -- "$directory/release" "$directory"' EXIT
mkdir -- "$directory/release"
for asset in "${assets[@]}"; do printf 'fixture\n' > "$asset"; done
export TEST_DIRECTORY="$directory"
export PATH="$directory:$PATH"
export GITHUB_STEP_SUMMARY="$directory/summary"

export GH_TOKEN=read-token
export REPO=Alter-Igor/opencode
export GITHUB_EVENT_NAME=workflow_dispatch
export GITHUB_REF=refs/heads/dev
export GITHUB_RUN_ID=123
export GITHUB_RUN_ATTEMPT=1
export STABLE_TOKEN=write-token
export DRY_RUN=0
export OPERATION=promote
export STABLE_TAG=opencodealt-v2.2.5-alt.11
export EDGE_TAG=opencodealt-v2.2.5-alt.12
export STABLE_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
export EDGE_SHA=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
export TAG="$EDGE_TAG"
export EXPECTED_SHA="$EDGE_SHA"

cat > "$directory/gh" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail

if [[ $GH_TOKEN == edge-token ]]; then
  case "$*" in
    "api --method POST repos/$REPO/git/refs -f ref=refs/tags/$EDGE_TAG -f sha=$EDGE_SHA --silent")
      [[ ${SCENARIO:-} == edge-new ]]
      ;;
    "api repos/$REPO/git/ref/tags/$EDGE_TAG --jq "*)
      if [[ ${SCENARIO:-} == edge-tag-moved ]]; then printf "%s\n" "$STABLE_SHA";
      else printf "%s\n" "$EDGE_SHA"; fi
      ;;
    "release create $EDGE_TAG "*" --verify-tag "*" --prerelease --latest=false "*)
      printf "%s\n" "$EDGE_TAG" >> "$TEST_DIRECTORY/mutations"
      ;;
    *) printf "Unexpected fake edge gh arguments: %s\n" "$*" >&2; exit 2 ;;
  esac
  exit
fi
if [[ "$*" == "api --method PATCH repos/$REPO/releases/12 -F prerelease=false -f make_latest=true --silent" ]]; then
  [[ $GH_TOKEN == write-token ]]
  printf "%s\n" "$TAG" >> "$TEST_DIRECTORY/mutations"
  exit
fi
[[ $GH_TOKEN == read-token ]]
if [[ $1 == issue ]]; then
  if [[ ${SCENARIO:-} == hold ]]; then printf "1\n"; else printf "0\n"; fi
  exit
fi
[[ $1 == api ]]
case "$2" in
  "repos/$REPO/environments/opencodealt-stable")
    if [[ ${SCENARIO:-} != missing-rules ]]; then printf "42\n"; fi
    ;;
  "repos/$REPO/actions/runs/123/approvals")
    if [[ ${SCENARIO:-} == unapproved ]]; then printf "false\n"; else printf "true\n"; fi
    ;;
  "repos/$REPO/git/ref/tags/$STABLE_TAG") printf "commit\t%s\n" "$STABLE_SHA" ;;
  "repos/$REPO/git/ref/tags/$EDGE_TAG")
    if [[ ${SCENARIO:-} == mismatch || (${SCENARIO:-} == moved && -e $TEST_DIRECTORY/tag-checked) ]]; then
      printf "commit\t%s\n" "$STABLE_SHA"
    else
      printf "commit\t%s\n" "$EDGE_SHA"
      : > "$TEST_DIRECTORY/tag-checked"
    fi
    ;;
  "repos/$REPO/releases/latest")
    if [[ -s $TEST_DIRECTORY/mutations && ${SCENARIO:-} != unchanged-latest ]]; then
      tail -n 1 "$TEST_DIRECTORY/mutations"
    elif [[ $OPERATION == rollback ]]; then
      printf "%s\n" "$EDGE_TAG"
    else
      printf "%s\n" "$STABLE_TAG"
    fi
    ;;
  "repos/$REPO/releases/tags/$TAG")
    draft=false
    prerelease=true
    published=2020-01-01T00:00:00Z
    if [[ ${SCENARIO:-} == draft ]]; then draft=true; fi
    if [[ ${SCENARIO:-} == new ]]; then published="$(date -u +%Y-%m-%dT%H:%M:%SZ)"; fi
    if [[ $OPERATION == rollback ]]; then prerelease=false; fi
    printf "12\t%s\t%s\t%s\t%s\n" "$TAG" "$draft" "$prerelease" "$published"
    ;;
  "repos/$REPO/compare/$STABLE_SHA...$EDGE_SHA")
    if [[ ${SCENARIO:-} == diverged ]]; then printf "diverged\n"; else printf "ahead\n"; fi
    ;;
  "repos/$REPO/compare/$EDGE_SHA...$STABLE_SHA") printf "behind\n" ;;
  "repos/$REPO/releases/12")
    if [[ $OPERATION == rollback ]]; then printf "%s\tfalse\tfalse\n" "$TAG";
    else printf "%s\tfalse\ttrue\n" "$TAG"; fi
    ;;
  *) printf "Unexpected fake gh arguments: %s\n" "$*" >&2; exit 2 ;;
esac
MOCK
chmod +x "$directory/gh"

script="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)/opencodealt-promote.sh"

reset_fixture() { rm -f -- "$directory/mutations" "$directory/tag-checked"; }

expect_failure() {
  local expected="$1" output
  shift
  reset_fixture
  if output="$(env "$@" bash "$script" 2>&1)"; then
    printf "Expected failure containing %s, got success: %s\n" "$expected" "$output" >&2
    exit 1
  fi
  if [[ $output != *"$expected"* || -e $directory/mutations ]]; then
    printf "Expected failure containing %s and no mutation, got: %s\n" "$expected" "$output" >&2
    exit 1
  fi
}

expect_failure "manual dispatch from dev" GITHUB_EVENT_NAME=schedule
expect_failure "manual dispatch from dev" GITHUB_REF=refs/heads/feature
expect_failure "full lowercase commit SHA" EXPECTED_SHA=
expect_failure "fresh workflow dispatch" GITHUB_RUN_ATTEMPT=2
expect_failure "release credential is unavailable" STABLE_TOKEN=
expect_failure "Configure required reviewers" SCENARIO=missing-rules
expect_failure "no recorded human approval" SCENARIO=unapproved
expect_failure "instead of" SCENARIO=mismatch
expect_failure "published opencodealt release" SCENARIO=draft
expect_failure "stable history" SCENARIO=diverged
expect_failure "release-hold issues" SCENARIO=hold
expect_failure "soak for at least three days" SCENARIO=new
expect_failure "target tag changed" SCENARIO=moved

reset_fixture
output="$(DRY_RUN=1 STABLE_TOKEN= bash "$script")"
[[ $output == *"DRY RUN: promote $EDGE_TAG"* && ! -e $directory/mutations ]]

reset_fixture
output="$(bash "$script")"
[[ $output == *"Verified promote: stable is $EDGE_TAG"* && "$(cat "$directory/mutations")" == "$EDGE_TAG" ]]

reset_fixture
output="$(OPERATION=rollback SCENARIO=hold TAG="$STABLE_TAG" EXPECTED_SHA="$STABLE_SHA" bash "$script")"
[[ $output == *"Verified rollback: stable is $STABLE_TAG"* && "$(cat "$directory/mutations")" == "$STABLE_TAG" ]]

reset_fixture
if output="$(SCENARIO=unchanged-latest bash "$script" 2>&1)"; then
  printf "Expected verification failure: %s\n" "$output" >&2
  exit 1
fi
[[ $output == *"Latest does not match"* && "$(cat "$directory/mutations")" == "$EDGE_TAG" ]]

workflow="$(dirname -- "$script")/../workflows/opencodealt-release.yml"
read_jobs="$(sed -n '/^  publish:$/q;p' "$workflow")"
publish_job="$(sed -n '/^  publish:$/,$p' "$workflow")"
[[ $read_jobs == *$'\npermissions:\n  contents: read\n'* && $read_jobs != *'contents: write'* ]]
[[ $publish_job == *$'\n    permissions:\n      contents: write\n'* ]]
[[ $publish_job == *"github.repository == 'Alter-Igor/opencode' && github.ref == 'refs/heads/dev'"* ]]
download_action='^      - uses: actions/download-artifact@[0-9a-f]{40}( # [^[:cntrl:]]*)?$'
[[ $(awk '/^      - uses:/ {print}' <<< "$publish_job") =~ $download_action ]]
edge_publish="$(awk '
  /^      - name: Publish edge release$/ {publish=1}
  publish && /^        run: \|$/ {code=1; next}
  code {sub(/^          /, ""); print}
' "$workflow")"
[[ -n $edge_publish ]]

run_edge() (
  cd -- "$directory"
  GH_TOKEN=edge-token GITHUB_REPOSITORY="$REPO" VERSION="${EDGE_TAG#opencodealt-v}" SHA="${2:-$EDGE_SHA}" \
    SCENARIO="$1" bash -c "$edge_publish"
)

reset_fixture
run_edge edge-new >/dev/null
[[ "$(cat "$directory/mutations")" == "$EDGE_TAG" ]]
reset_fixture
run_edge edge-existing >/dev/null
[[ "$(cat "$directory/mutations")" == "$EDGE_TAG" ]]
reset_fixture
if output="$(run_edge edge-tag-moved 2>&1)"; then
  printf "Expected edge tag mismatch failure: %s\n" "$output" >&2
  exit 1
fi
[[ $output == *"must point to the build commit"* && ! -e $directory/mutations ]]

reset_fixture
if output="$(run_edge edge-new bad-sha 2>&1)"; then
  printf "Expected malformed build SHA failure: %s\n" "$output" >&2
  exit 1
fi
[[ $output == *"Invalid pinned build version or SHA"* && ! -e $directory/mutations ]]

reset_fixture
rm -f -- "${assets[0]}"
if output="$(run_edge edge-new 2>&1)"; then
  printf "Expected missing build asset failure: %s\n" "$output" >&2
  exit 1
fi
[[ $output == *"Missing or invalid release asset"* && ! -e $directory/mutations ]]

printf "17 mock Stable scenarios, 5 mock EDGE scenarios and EDGE permission checks passed.\n"
