#!/bin/sh
set -u
dir=$(mktemp -d "${RUNNER_TEMP:?RUNNER_TEMP is not set}/slicc-staging-run-XXXXXX") || exit 1
trap 'rm -rf "$dir"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
SLICC_STAGING_SECRETS=$dir node "$(dirname "$0")/cf-staging.mjs" "$@"
