#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
cargo build --locked -p domport-ffi
lib=${CARGO_TARGET_DIR:-target}/debug
env -u IPHONEOS_DEPLOYMENT_TARGET cc -std=c11 -Wall -Wextra -Werror -Icontracts/include contracts/checks/abi.c -L"$lib" -Wl,-rpath,"$(cd "$lib" && pwd)" -ldomport -o "$lib/abi-check"
"$lib/abi-check"
