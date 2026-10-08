#!/bin/sh
# Build the libsecp256k1 N-API addon for THIS machine.
#
#   sh signature/native/build_secp256k1.sh   (from SLUFTest/machine)
#
# The addon must be built on the machine that will run it. A binary built on an
# x86-64 laptop fails to load on an armv7 Pi with "wrong ELF class: ELFCLASS64",
# and because there is no software fallback any more (see ../secp256k1.js) the
# process refuses to start rather than silently signing about ten times slower.
#
# Source order for libsecp256k1 itself:
#   1. $SECP256K1_PREFIX          an already-installed copy (lib + include)
#   2. signature/vendor/libsecp256k1  vendored source, no network needed
#   3. git clone $SECP256K1_VERSION as a last resort
set -eu

NATIVE_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SIGNATURE_DIR=$(CDPATH= cd -- "$NATIVE_DIR/.." && pwd)
VENDOR_SRC="$SIGNATURE_DIR/vendor/libsecp256k1"
SECP256K1_VERSION=${SECP256K1_VERSION:-v0.6.0}
BUILD_ROOT=

cleanup() {
  if [ -n "$BUILD_ROOT" ] && [ -d "$BUILD_ROOT" ]; then
    rm -rf "$BUILD_ROOT"
  fi
}
trap cleanup EXIT HUP INT TERM

find_lib() {
  find "$SECP256K1_PREFIX" -name libsecp256k1.a -type f 2>/dev/null | head -n 1
}

if [ -z "${SECP256K1_PREFIX:-}" ]; then
  BUILD_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/secp256k1-build.XXXXXX")
  SECP256K1_PREFIX="$BUILD_ROOT/install"
fi

if [ -z "$(find_lib)" ]; then
  command -v cmake >/dev/null || { echo "cmake is required (sudo apt install cmake)" >&2; exit 1; }

  if [ -z "$BUILD_ROOT" ]; then
    BUILD_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/secp256k1-build.XXXXXX")
  fi
  mkdir -p "$SECP256K1_PREFIX"

  if [ -d "$VENDOR_SRC" ]; then
    echo "building libsecp256k1 from vendored source: $VENDOR_SRC"
    SRC="$VENDOR_SRC"
  else
    command -v git >/dev/null || { echo "git required when vendor/libsecp256k1 is absent" >&2; exit 1; }
    echo "vendored source missing, cloning $SECP256K1_VERSION"
    git clone --depth 1 --branch "$SECP256K1_VERSION" \
      https://github.com/bitcoin-core/secp256k1.git "$BUILD_ROOT/source"
    SRC="$BUILD_ROOT/source"
  fi

  cmake -S "$SRC" -B "$BUILD_ROOT/build" \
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
[ -n "$SECP256K1_LIB" ] || { echo "libsecp256k1.a not found under $SECP256K1_PREFIX" >&2; exit 1; }

command -v node >/dev/null || { echo "node is required to build and self-test the addon" >&2; exit 1; }
if [ -z "${NODE_INCLUDE:-}" ]; then
  # Prefer the headers shipped with the node that will load the addon (nvm,
  # official tarballs), then the distribution's libnode-dev.
  NODE_PREFIX=$(dirname -- "$(dirname -- "$(command -v node)")")
  for candidate in "$NODE_PREFIX/include/node" /usr/include/node /usr/local/include/node; do
    if [ -f "$candidate/node_api.h" ]; then
      NODE_INCLUDE=$candidate
      break
    fi
  done
fi
if [ -z "${NODE_INCLUDE:-}" ] || [ ! -f "$NODE_INCLUDE/node_api.h" ]; then
  echo "Node.js N-API headers not found. Install libnode-dev, or set NODE_INCLUDE." >&2
  exit 1
fi

${CC:-cc} -O2 -fPIC -shared -Wall -Wextra -std=c11 \
  -I"$NODE_INCLUDE" \
  -I"$SECP256K1_PREFIX/include" \
  "$NATIVE_DIR/secp256k1_napi.c" \
  "$SECP256K1_LIB" \
  -o "$NATIVE_DIR/secp256k1.node"

echo "built $NATIVE_DIR/secp256k1.node"

# Prove it loads, hashes, signs, and stays interoperable with OpenSSL before
# declaring success. The vectors are fixed: a throwaway key, a high-s signature
# OpenSSL produced for it, and the deterministic (RFC 6979) signature this
# addon must reproduce exactly.
node -e "
const s = require('$SIGNATURE_DIR/secp256k1');
const check = (ok, what) => { if (ok !== true) throw new Error('addon self-test failed: ' + what); };
const key = Buffer.from('a111c06e0a76ba78d4be7cc55c3089fcf803ea2e68d69bf627a03ca513247c55', 'hex');
const point = Buffer.from('045c26f6194cef36323d0801db26a1571b8285810fc32554fdbaaa65994bfbd93a326898cb3aacfe802c80d39229967cfb81ea0db8dee938cbaac62b9adf38c7df', 'hex');
const openssl = Buffer.from('30460221009f0cfd3e15692a2f10d3d7096f9ad74c381cdadd1e84bd8f8a63b71aa2d71564022100c1ea7c2e2490e80c3978c715498578da6ddbf8f04d931dd62430044393b132d2', 'hex');
const expected = '304502210082b2e5a69049d402b8712eb8b0872b0ef013f6920660daabc6ae9dbc9332e7a002203b83715145effcfab7d6811dd0cebe797528246ecf519ac5b841146c1504fb24';
const msg = 'SLUF self-test';
check(s.sha256Hex('abc') === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', 'SHA-256');
check(s.publicKeyFromPrivate(key).equals(point), 'public key derivation');
check(s.sign(msg, key).toString('hex') === expected, 'deterministic signature');
check(s.verify(msg, Buffer.from(expected, 'hex'), point), 'verify own signature');
check(s.verify(msg, openssl, point), 'verify OpenSSL high-s signature');
check(s.verify(msg + '!', openssl, point) === false, 'reject tampered message');
console.log('self-test passed: hashes, signs, verifies, interoperable with OpenSSL');
"
