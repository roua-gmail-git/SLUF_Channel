#!/bin/sh
set -eu

NATIVE_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SECP256K1_VERSION=${SECP256K1_VERSION:-v0.6.0}
BUILD_ROOT=

cleanup() {
  if [ -n "$BUILD_ROOT" ] && [ -d "$BUILD_ROOT" ]; then
    rm -rf "$BUILD_ROOT"
  fi
}
trap cleanup EXIT HUP INT TERM

if [ -z "${SECP256K1_PREFIX:-}" ]; then
  BUILD_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/qugrids-secp256k1.XXXXXX")
  SECP256K1_PREFIX="$BUILD_ROOT/install"
fi

find_lib() {
  find "$SECP256K1_PREFIX" -name libsecp256k1.a -type f 2>/dev/null | head -n 1
}

if [ -z "$(find_lib)" ]; then
  command -v git >/dev/null || { echo "git is required" >&2; exit 1; }
  command -v cmake >/dev/null || { echo "cmake is required" >&2; exit 1; }

  if [ -z "$BUILD_ROOT" ]; then
    BUILD_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/qugrids-secp256k1.XXXXXX")
  fi
  mkdir -p "$SECP256K1_PREFIX"

  git clone --depth 1 --branch "$SECP256K1_VERSION" \
    https://github.com/bitcoin-core/secp256k1.git "$BUILD_ROOT/source"
  cmake -S "$BUILD_ROOT/source" -B "$BUILD_ROOT/build" \
    -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_INSTALL_PREFIX="$SECP256K1_PREFIX" \
    -DCMAKE_POSITION_INDEPENDENT_CODE=ON \
    -DBUILD_SHARED_LIBS=OFF \
    -DSECP256K1_BUILD_BENCHMARK=OFF \
    -DSECP256K1_BUILD_TESTS=OFF \
    -DSECP256K1_BUILD_EXHAUSTIVE_TESTS=OFF \
    -DSECP256K1_BUILD_CTIME_TESTS=OFF \
    -DSECP256K1_BUILD_EXAMPLES=OFF
  cmake --build "$BUILD_ROOT/build" -j"$(nproc 2>/dev/null || echo 2)"
  cmake --install "$BUILD_ROOT/build"
fi

SECP256K1_LIB=$(find_lib)
[ -n "$SECP256K1_LIB" ] || { echo "libsecp256k1.a not found" >&2; exit 1; }

if [ -z "${NODE_INCLUDE:-}" ]; then
  for candidate in /usr/include/node /usr/local/include/node; do
    if [ -f "$candidate/node_api.h" ]; then
      NODE_INCLUDE=$candidate
      break
    fi
  done
fi
if [ -z "${NODE_INCLUDE:-}" ] || [ ! -f "$NODE_INCLUDE/node_api.h" ]; then
  echo "Node.js N-API headers were not found; set NODE_INCLUDE." >&2
  exit 1
fi

${CC:-cc} -O2 -fPIC -shared -Wall -Wextra -std=c11 \
  -I"$NODE_INCLUDE" \
  -I"$SECP256K1_PREFIX/include" \
  "$NATIVE_DIR/secp256k1_napi.c" \
  "$SECP256K1_LIB" \
  -o "$NATIVE_DIR/secp256k1.node"

echo "built $NATIVE_DIR/secp256k1.node"
