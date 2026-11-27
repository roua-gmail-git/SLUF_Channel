/*
 * ECDSA over secp256k1, backed by libsecp256k1 instead of OpenSSL's generic
 * elliptic-curve path.
 *
 * This is the *same* signature scheme SLUF already uses -- same curve, same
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
 * cc -O2 -fPIC -shared -I<node> -I<secp>/include secp256k1_napi.c \
 *    <secp>/lib/libsecp256k1.a -o secp256k1.node
 */
#include <node_api.h>
#include <secp256k1.h>

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#define SECP256K1_PRIVATE_KEY_BYTES 32
#define SECP256K1_HASH_BYTES 32
#define SECP256K1_MAX_DER_BYTES 72

/* One context for the lifetime of the process. Creating it is comparatively
 * expensive (it builds the precomputed tables that make this fast), so doing
 * it per call would give back exactly the speed this module exists to gain. */
static secp256k1_context *shared_context = NULL;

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

/* sign(messageHash32, privateKey32) -> Buffer (DER) */
static napi_value sign(napi_env env, napi_callback_info info) {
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
  if (secp256k1_ecdsa_sign(shared_context, &signature, hash, secret_key,
                           NULL, NULL) != 1) {
    return throw_error(env, "secp256k1 signing failed");
  }

  uint8_t der[SECP256K1_MAX_DER_BYTES];
  size_t der_length = sizeof(der);
  if (secp256k1_ecdsa_signature_serialize_der(shared_context, der, &der_length,
                                              &signature) != 1) {
    return throw_error(env, "secp256k1 DER serialization failed");
  }

  void *out = NULL;
  napi_value result;
  if (napi_create_buffer_copy(env, der_length, der, &out, &result) != napi_ok) {
    return throw_error(env, "could not allocate signature buffer");
  }
  return result;
}

/* verify(messageHash32, derSignature, publicKey) -> boolean
 * publicKey is 33-byte compressed or 65-byte uncompressed SEC1. */
static napi_value verify(napi_env env, napi_callback_info info) {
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

  napi_value result;
  secp256k1_pubkey public_key;
  if (secp256k1_ec_pubkey_parse(shared_context, &public_key, public_key_bytes,
                                public_key_length) != 1) {
    napi_get_boolean(env, false, &result);
    return result;
  }

  secp256k1_ecdsa_signature signature;
  if (secp256k1_ecdsa_signature_parse_der(shared_context, &signature, der,
                                          der_length) != 1) {
    napi_get_boolean(env, false, &result);
    return result;
  }

  /* OpenSSL does not normalise s, and libsecp256k1 rejects high-s outright.
   * Without this, roughly half of all OpenSSL-produced signatures would fail
   * to verify here -- an interoperability break, not a security check. */
  secp256k1_ecdsa_signature normalized;
  secp256k1_ecdsa_signature_normalize(shared_context, &normalized, &signature);

  const int ok = secp256k1_ecdsa_verify(shared_context, &normalized, hash, &public_key);
  napi_get_boolean(env, ok == 1, &result);
  return result;
}

/* publicKeyFromPrivate(privateKey32, compressed) -> Buffer */
static napi_value public_key_from_private(napi_env env, napi_callback_info info) {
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
  if (secp256k1_ec_pubkey_create(shared_context, &public_key, secret_key) != 1) {
    return throw_error(env, "secp256k1 public key derivation failed");
  }

  uint8_t serialized[65];
  size_t serialized_length = compressed ? 33 : 65;
  secp256k1_ec_pubkey_serialize(
      shared_context, serialized, &serialized_length, &public_key,
      compressed ? SECP256K1_EC_COMPRESSED : SECP256K1_EC_UNCOMPRESSED);

  void *out = NULL;
  napi_value result;
  if (napi_create_buffer_copy(env, serialized_length, serialized, &out, &result) != napi_ok) {
    return throw_error(env, "could not allocate public key buffer");
  }
  return result;
}

static napi_value init(napi_env env, napi_value exports) {
  shared_context = secp256k1_context_create(
      SECP256K1_CONTEXT_SIGN | SECP256K1_CONTEXT_VERIFY);
  if (shared_context == NULL) {
    return throw_error(env, "could not create secp256k1 context");
  }

  const napi_property_descriptor properties[] = {
      {"sign", NULL, sign, NULL, NULL, NULL, napi_default, NULL},
      {"verify", NULL, verify, NULL, NULL, NULL, napi_default, NULL},
      {"publicKeyFromPrivate", NULL, public_key_from_private, NULL, NULL, NULL,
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

