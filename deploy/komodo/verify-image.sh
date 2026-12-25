#!/usr/bin/env bash
# One public scraper-test page, one temporary container and one disposable capture volume.
# VARIANT=browser checks the -browser image instead (2.3.1+): Chromium sized as in compose.browser.yaml, the page
# rendered as a mobile device, and the capture's metadata naming the device and fetch method.
set -euo pipefail
version=2.7.1
variant=${VARIANT:-light}
case "$variant" in
  light) image=ghcr.io/j-zulick/crawlee-server:$version ;;
  browser) image=ghcr.io/j-zulick/crawlee-server:$version-browser ;;
  *) echo "VARIANT must be light or browser" >&2; exit 2 ;;
esac
fixture=https://books.toscrape.com/catalogue/a-light-in-the-attic_1000/index.html
scratch=$(mktemp -d)
cid='' volume=''
cleanup() {
  if [[ -n "$cid" ]]; then docker rm -f "$cid" >/dev/null; fi
  if [[ -n "$volume" ]]; then docker volume rm "$volume" >/dev/null; fi
  rm -rf "$scratch"
}
trap cleanup EXIT
export CRAWL_TOKEN
CRAWL_TOKEN=$(openssl rand -hex 32)
# A version is pinned here before its images exist: the release is made from main afterwards. Only that case
# ("manifest unknown") is skipped: on a pull request, and on main while the pinned version is package.json's and has no
# tag yet. When the release has published the images, the run it starts does the real check. A missing image after the tag,
# and any other registry error (outage, rate limit, auth), still fails.
if ! inspect_err=$(docker manifest inspect "$image" 2>&1 >/dev/null); then
  if grep -qiE 'manifest unknown|no such manifest' <<<"$inspect_err"; then
    unreleased=no
    case "${GITHUB_EVENT_NAME:-}" in
      pull_request) unreleased=yes ;;
      push)
        tag=$(git ls-remote --tags origin "refs/tags/v$version")   # an error here ends the script
        if [[ -z "$tag" && "$(jq -r .version package.json)" == "$version" ]]; then unreleased=yes; fi ;;
    esac
    if [[ "$unreleased" == yes ]]; then
      echo "::notice::$image is not released yet; nothing to check. The run after its release checks it."
      exit 0
    fi
  fi
  echo "cannot inspect $image: $inspect_err" >&2; exit 1
fi
docker pull "$image" >/dev/null
volume=$(docker volume create)
extra=()
if [[ "$variant" == browser ]]; then extra=(--init --shm-size 1g --memory 2g); fi
cid=$(docker run -d --read-only --tmpfs /tmp:size=512m --cap-drop ALL "${extra[@]}" \
  --security-opt no-new-privileges -e CRAWL_TOKEN \
  -v "$volume:/var/lib/crawlee-captures" -p 127.0.0.1::8794 "$image")
endpoint=http://$(docker port "$cid" 8794/tcp)
curl -fsS --retry 15 --retry-delay 1 --retry-all-errors --max-time 4 --retry-max-time 30 "$endpoint/healthz" > "$scratch/health"
jq -e --arg version "$version" '.ok and .version == $version and .firecrawl == false' "$scratch/health" >/dev/null
if [[ "$variant" == browser ]]; then
  jq -e '.browser.devices == ["desktop","mobile","tablet"]' "$scratch/health" >/dev/null
  request=$(jq -nc --arg url "$fixture" '{start_urls:[$url],mode:"page",render:"browser",device:"mobile",max_pages:1,capture:true}')
else
  jq -e '.browser == false' "$scratch/health" >/dev/null
  request=$(jq -nc --arg url "$fixture" '{start_urls:[$url],mode:"page",render:"never",max_pages:1,capture:true}')
fi
curl -fsS --max-time 100 -H "Authorization: Bearer $CRAWL_TOKEN" -H 'Content-Type: application/json' \
  --data "$request" "$endpoint/v1/crawl" > "$scratch/crawl"
jq '{status, failures, refused, capture, browser, titles: [.records[].title]}' "$scratch/crawl"
jq -e '.capture.stored == 1 and (.records | length) == 1 and .records[0].title == "A Light in the Attic"' "$scratch/crawl" >/dev/null
if [[ "$variant" == browser ]]; then
  jq -e '.records[0].fetched_via == "browser" and .records[0].device == "mobile" and .browser.pages_rendered == 1' "$scratch/crawl" >/dev/null
fi
id=$(jq -er '.records[0].capture_id' "$scratch/crawl")
expected=$(jq -er '.records[0].sha256' "$scratch/crawl")
curl -fsS -H "Authorization: Bearer $CRAWL_TOKEN" "$endpoint/v1/captures/$id" -o "$scratch/body"
actual=$(openssl dgst -sha256 "$scratch/body" | awk '{print $NF}')
test "$expected" = "$actual"
if [[ "$variant" == browser ]]; then
  curl -fsS -H "Authorization: Bearer $CRAWL_TOKEN" "$endpoint/v1/captures/$id/meta" > "$scratch/meta"
  jq -e '.fetch_method == "browser" and .rendered == true and .device == "mobile" and (.user_agent | test("Mobile"))' "$scratch/meta" >/dev/null
fi
printf 'Image %s (%s), fixture title verified, 1 record, 1 capture, SHA-256 %s\n' "$version" "$variant" "$actual"
