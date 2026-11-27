/*
 * ECDSA-SHA256 over secp256k1 for SLUF, backed by libsecp256k1. node:crypto is
 * not involved anywhere: this addon computes the SHA-256 message digest, signs,
 * verifies and validates keys.
 *
 * This is the *same* signature scheme SLUF has always used -- same curve, same
 * SHA-256 pre-hash, same DER encoding on the wire -- so signatures produced
 * here verify under OpenSSL and vice versa, and the provisioned metadata keys
 * are unchanged. Only the implementation differs.
 *
 * The reason it is worth having: OpenSSL ships a hand-optimised P-256
 * (ecp_nistz256) and nothing equivalent for secp256k1, so secp256k1 falls back
 * to generic bignum arithmetic. On the testbed Pi that costs 5.4 ms to sign
 * where P-256 costs 0.55 ms -- the hardware is fine, the implementation is
 * missing. libsecp256k1 is the implementation.
 *
 * Two compatibility details that matter:
 *
 *   - libsecp256k1 always produces low-s signatures and rejects high-s ones.
 *     OpenSSL does neither. Verification therefore normalises s first, so a
 *     signature made by OpenSSL (or by an older build) still verifies here.
 *
 *   - libsecp256k1 derives its nonce with RFC 6979, so signing is
 *     deterministic where OpenSSL's was randomised. Both are valid ECDSA and
 *     verify identically; determinism also removes the nonce-reuse failure
 *     mode. The bytes of a signature over the same message will differ from
 *     what OpenSSL produced, which matters only if something compared
 *     signatures byte-for-byte -- nothing in SLUF does.
 *
 * Exports (all byte arguments are Buffers):
 *   sha256(data)                              -> 32-byte digest
 *   sign(digest32, privateKey32)              -> DER signature
 *   verify(digest32, derSignature, publicKey) -> boolean
 *   publicKeyFromPrivate(privateKey32, compressed = true) -> SEC1 point
 *   publicKeyNormalize(publicKey)             -> 65-byte uncompressed point
 * Public keys are 33-byte compressed or 65-byte uncompressed SEC1 points.
 *
 * cc -O2 -fPIC -shared -I<node> -I<secp>/include secp256k1_napi.c \
 *    <secp>/lib/libsecp256k1.a -o secp256k1.node
 */
#include <node_api.h>
#include <secp256k1.h>

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <sys/random.h>
#include <sys/types.h>

#define SECP256K1_PRIVATE_KEY_BYTES 32
#define SECP256K1_HASH_BYTES 32
#define SECP256K1_MAX_DER_BYTES 72
#define SECP256K1_UNCOMPRESSED_BYTES 65
#define SECP256K1_COMPRESSED_BYTES 33

/* ---------------------------------------------------------------------------
 * SHA-256 (FIPS 180-4). One-shot: SLUF only ever digests a complete message.
 * ------------------------------------------------------------------------- */

static const uint32_t SHA256_ROUND_CONSTANTS[64] = {
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
    0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
    0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
    0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2};

#define ROTR32(x, n) (((x) >> (n)) | ((x) << (32 - (n))))

static void sha256_compress(uint32_t state[8], const uint8_t block[64]) {
  uint32_t w[64];
  for (int i = 0; i < 16; i++) {
    w[i] = ((uint32_t)block[4 * i] << 24) | ((uint32_t)block[4 * i + 1] << 16) |
           ((uint32_t)block[4 * i + 2] << 8) | (uint32_t)block[4 * i + 3];
  }
  for (int i = 16; i < 64; i++) {
    const uint32_t s0 = ROTR32(w[i - 15], 7) ^ ROTR32(w[i - 15], 18) ^ (w[i - 15] >> 3);
    const uint32_t s1 = ROTR32(w[i - 2], 17) ^ ROTR32(w[i - 2], 19) ^ (w[i - 2] >> 10);
    w[i] = w[i - 16] + s0 + w[i - 7] + s1;
  }

  uint32_t a = state[0], b = state[1], c = state[2], d = state[3];
  uint32_t e = state[4], f = state[5], g = state[6], h = state[7];
  for (int i = 0; i < 64; i++) {
    const uint32_t sum1 = ROTR32(e, 6) ^ ROTR32(e, 11) ^ ROTR32(e, 25);
    const uint32_t choose = (e & f) ^ (~e & g);
    const uint32_t t1 = h + sum1 + choose + SHA256_ROUND_CONSTANTS[i] + w[i];
    const uint32_t sum0 = ROTR32(a, 2) ^ ROTR32(a, 13) ^ ROTR32(a, 22);
    const uint32_t majority = (a & b) ^ (a & c) ^ (b & c);
    const uint32_t t2 = sum0 + majority;
    h = g;
    g = f;
    f = e;
    e = d + t1;
    d = c;
    c = b;
    b = a;
    a = t1 + t2;
  }
  state[0] += a;
  state[1] += b;
  state[2] += c;
  state[3] += d;
  state[4] += e;
  state[5] += f;
  state[6] += g;
  state[7] += h;
}

static void sha256(const uint8_t *data, size_t length, uint8_t digest[32]) {
  uint32_t state[8] = {0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                       0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};
  size_t offset = 0;
  for (; length - offset >= 64; offset += 64) {
    sha256_compress(state, data + offset);
  }

  /* Final one or two blocks: the remaining bytes, 0x80, zero padding and the
   * message length in bits as a 64-bit big-endian integer. */
  uint8_t tail[128] = {0};
  const size_t remaining = length - offset;
  if (remaining > 0) {
    memcpy(tail, data + offset, remaining);
  }
  tail[remaining] = 0x80;
  const size_t tail_length = remaining < 56 ? 64 : 128;
  const uint64_t bit_length = (uint64_t)length * 8;
  for (int i = 0; i < 8; i++) {
    tail[tail_length - 1 - i] = (uint8_t)(bit_length >> (8 * i));
  }
  sha256_compress(state, tail);
  if (tail_length == 128) {
    sha256_compress(state, tail + 64);
  }

  for (int i = 0; i < 8; i++) {
    digest[4 * i] = (uint8_t)(state[i] >> 24);
    digest[4 * i + 1] = (uint8_t)(state[i] >> 16);
    digest[4 * i + 2] = (uint8_t)(state[i] >> 8);
    digest[4 * i + 3] = (uint8_t)state[i];
  }
}

/* ---------------------------------------------------------------------------
 * N-API glue
 * ------------------------------------------------------------------------- */

/* Each JS environment -- the main thread and every worker thread that loads
 * the addon -- gets its own context, stored as N-API instance data and freed
 * when that environment shuts down. Contexts are cheap in libsecp256k1 0.6
 * (the precomputed tables are static), and a per-environment context can be
 * randomised without racing a signature running on another thread. */
static void destroy_context(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  secp256k1_context_destroy((secp256k1_context *)data);
}

static const secp256k1_context *context_for(napi_env env) {
  void *data = NULL;
  if (napi_get_instance_data(env, &data) != napi_ok || data == NULL) {
    napi_throw_error(env, NULL, "secp256k1 context is not initialised");
    return NULL;
  }
  return (const secp256k1_context *)data;
}

static napi_value throw_error(napi_env env, const char *message) {
  napi_throw_error(env, NULL, message);
  return NULL;
}

static bool get_buffer(
    napi_env env,
    napi_value value,
    const char *name,
    size_t required_length,
    uint8_t **data,
    size_t *length) {
  bool is_buffer = false;
  if (napi_is_buffer(env, value, &is_buffer) != napi_ok || !is_buffer) {
    napi_throw_type_error(env, NULL, name);
    return false;
  }
  void *raw = NULL;
  size_t raw_length = 0;
  if (napi_get_buffer_info(env, value, &raw, &raw_length) != napi_ok) {
    napi_throw_error(env, NULL, name);
    return false;
  }
  if (required_length != 0 && raw_length != required_length) {
    napi_throw_range_error(env, NULL, name);
    return false;
  }
  *data = (uint8_t *)raw;
  *length = raw_length;
  return true;
}

static napi_value buffer_copy(napi_env env, const uint8_t *bytes, size_t length) {
  void *out = NULL;
  napi_value result;
  if (napi_create_buffer_copy(env, length, bytes, &out, &result) != napi_ok) {
    return throw_error(env, "could not allocate result buffer");
  }
  return result;
}

static napi_value boolean_value(napi_env env, bool value) {
  napi_value result;
  napi_get_boolean(env, value, &result);
  return result;
}

/* sha256(data) -> Buffer(32) */
static napi_value sha256_digest(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    return throw_error(env, "sha256(data) requires a buffer");
  }

  uint8_t *data = NULL;
  size_t data_length = 0;
  if (!get_buffer(env, argv[0], "data must be a Buffer", 0, &data, &data_length)) {
    return NULL;
  }

  uint8_t digest[SECP256K1_HASH_BYTES];
  sha256(data, data_length, digest);
  return buffer_copy(env, digest, sizeof(digest));
}

/* sign(messageHash32, privateKey32) -> Buffer (DER) */
static napi_value sign(napi_env env, napi_callback_info info) {
  const secp256k1_context *context = context_for(env);
  if (context == NULL) {
    return NULL;
  }

  size_t argc = 2;
  napi_value argv[2];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2) {
    return throw_error(env, "sign(messageHash, privateKey) requires two buffers");
  }

  uint8_t *hash = NULL, *secret_key = NULL;
  size_t hash_length = 0, secret_key_length = 0;
  if (!get_buffer(env, argv[0], "messageHash must be 32 bytes",
                  SECP256K1_HASH_BYTES, &hash, &hash_length)) {
    return NULL;
  }
  if (!get_buffer(env, argv[1], "privateKey must be 32 bytes",
                  SECP256K1_PRIVATE_KEY_BYTES, &secret_key, &secret_key_length)) {
    return NULL;
  }

  secp256k1_ecdsa_signature signature;
  if (secp256k1_ecdsa_sign(context, &signature, hash, secret_key, NULL, NULL) != 1) {
    return throw_error(env, "secp256k1 signing failed (invalid private key)");
  }

  uint8_t der[SECP256K1_MAX_DER_BYTES];
  size_t der_length = sizeof(der);
  if (secp256k1_ecdsa_signature_serialize_der(context, der, &der_length,
                                              &signature) != 1) {
    return throw_error(env, "secp256k1 DER serialization failed");
  }
  return buffer_copy(env, der, der_length);
}

/* verify(messageHash32, derSignature, publicKey) -> boolean
 * A malformed signature or public key is a failed verification, not an error. */
static napi_value verify(napi_env env, napi_callback_info info) {
  const secp256k1_context *context = context_for(env);
  if (context == NULL) {
    return NULL;
  }

  size_t argc = 3;
  napi_value argv[3];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 3) {
    return throw_error(env, "verify(messageHash, signature, publicKey) requires three buffers");
  }

  uint8_t *hash = NULL, *der = NULL, *public_key_bytes = NULL;
  size_t hash_length = 0, der_length = 0, public_key_length = 0;
  if (!get_buffer(env, argv[0], "messageHash must be 32 bytes",
                  SECP256K1_HASH_BYTES, &hash, &hash_length)) {
    return NULL;
  }
  if (!get_buffer(env, argv[1], "signature must be a Buffer", 0, &der, &der_length)) {
    return NULL;
  }
  if (!get_buffer(env, argv[2], "publicKey must be a Buffer", 0,
                  &public_key_bytes, &public_key_length)) {
    return NULL;
  }

  secp256k1_pubkey public_key;
  if (secp256k1_ec_pubkey_parse(context, &public_key, public_key_bytes,
                                public_key_length) != 1) {
    return boolean_value(env, false);
  }

  secp256k1_ecdsa_signature signature;
  if (secp256k1_ecdsa_signature_parse_der(context, &signature, der, der_length) != 1) {
    return boolean_value(env, false);
  }

  /* OpenSSL does not normalise s, and libsecp256k1 rejects high-s outright.
   * Without this, roughly half of all OpenSSL-produced signatures would fail
   * to verify here -- an interoperability break, not a security check. */
  secp256k1_ecdsa_signature normalized;
  secp256k1_ecdsa_signature_normalize(context, &normalized, &signature);

  const int ok = secp256k1_ecdsa_verify(context, &normalized, hash, &public_key);
  return boolean_value(env, ok == 1);
}

static napi_value serialize_public_key(
    napi_env env,
    const secp256k1_context *context,
    const secp256k1_pubkey *public_key,
    bool compressed) {
  uint8_t serialized[SECP256K1_UNCOMPRESSED_BYTES];
  size_t serialized_length =
      compressed ? SECP256K1_COMPRESSED_BYTES : SECP256K1_UNCOMPRESSED_BYTES;
  secp256k1_ec_pubkey_serialize(
      context, serialized, &serialized_length, public_key,
      compressed ? SECP256K1_EC_COMPRESSED : SECP256K1_EC_UNCOMPRESSED);
  return buffer_copy(env, serialized, serialized_length);
}

/* publicKeyFromPrivate(privateKey32, compressed = true) -> Buffer
 * Throws for a scalar that is not a valid private key (0 or >= the curve order). */
static napi_value public_key_from_private(napi_env env, napi_callback_info info) {
  const secp256k1_context *context = context_for(env);
  if (context == NULL) {
    return NULL;
  }

  size_t argc = 2;
  napi_value argv[2];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    return throw_error(env, "publicKeyFromPrivate(privateKey) requires a buffer");
  }

  uint8_t *secret_key = NULL;
  size_t secret_key_length = 0;
  if (!get_buffer(env, argv[0], "privateKey must be 32 bytes",
                  SECP256K1_PRIVATE_KEY_BYTES, &secret_key, &secret_key_length)) {
    return NULL;
  }

  bool compressed = true;
  if (argc >= 2) {
    napi_valuetype type;
    if (napi_typeof(env, argv[1], &type) == napi_ok && type == napi_boolean) {
      napi_get_value_bool(env, argv[1], &compressed);
    }
  }

  secp256k1_pubkey public_key;
  if (secp256k1_ec_pubkey_create(context, &public_key, secret_key) != 1) {
    return throw_error(env, "invalid secp256k1 private key");
  }
  return serialize_public_key(env, context, &public_key, compressed);
}

/* publicKeyNormalize(publicKey) -> Buffer(65)
 * Throws a RangeError for bytes that are not a point on the curve. */
static napi_value public_key_normalize(napi_env env, napi_callback_info info) {
  const secp256k1_context *context = context_for(env);
  if (context == NULL) {
    return NULL;
  }

  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1) {
    return throw_error(env, "publicKeyNormalize(publicKey) requires a buffer");
  }

  uint8_t *public_key_bytes = NULL;
  size_t public_key_length = 0;
  if (!get_buffer(env, argv[0], "publicKey must be a Buffer", 0,
                  &public_key_bytes, &public_key_length)) {
    return NULL;
  }

  secp256k1_pubkey public_key;
  if (secp256k1_ec_pubkey_parse(context, &public_key, public_key_bytes,
                                public_key_length) != 1) {
    napi_throw_range_error(env, NULL, "invalid secp256k1 public key");
    return NULL;
  }
  return serialize_public_key(env, context, &public_key, false);
}

static napi_value init(napi_env env, napi_value exports) {
  secp256k1_context *context = secp256k1_context_create(SECP256K1_CONTEXT_NONE);
  if (context == NULL) {
    return throw_error(env, "could not create secp256k1 context");
  }

  /* Blinding against side-channel leakage while signing, as the library
   * recommends. Optional hardening: without a seed it still signs correctly.
   * Randomising a context we just created only fails on API misuse. */
  uint8_t seed[32];
  if (getrandom(seed, sizeof(seed), 0) == (ssize_t)sizeof(seed) &&
      secp256k1_context_randomize(context, seed) != 1) {
    secp256k1_context_destroy(context);
    return throw_error(env, "could not randomise secp256k1 context");
  }

  if (napi_set_instance_data(env, context, destroy_context, NULL) != napi_ok) {
    secp256k1_context_destroy(context);
    return throw_error(env, "could not store secp256k1 context");
  }

  const napi_property_descriptor properties[] = {
      {"sha256", NULL, sha256_digest, NULL, NULL, NULL, napi_default, NULL},
      {"sign", NULL, sign, NULL, NULL, NULL, napi_default, NULL},
      {"verify", NULL, verify, NULL, NULL, NULL, napi_default, NULL},
      {"publicKeyFromPrivate", NULL, public_key_from_private, NULL, NULL, NULL,
       napi_default, NULL},
      {"publicKeyNormalize", NULL, public_key_normalize, NULL, NULL, NULL,
       napi_default, NULL},
  };
  if (napi_define_properties(env, exports,
                             sizeof(properties) / sizeof(properties[0]),
                             properties) != napi_ok) {
    return throw_error(env, "could not define secp256k1 exports");
  }
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
