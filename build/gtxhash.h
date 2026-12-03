/* gtxhash.h -- XXH3-64 (seed 0, the default secret) of exactly 4096 bytes: the snapshot chunk hash of
 * gtxwasm.c (gtx_chunk_hashes). wasm SIMD128 when compiled with -msimd128 (about twice the speed of
 * the earlier multiply-xorshift hash there, close to memory bandwidth), else scalar. Both are
 * XXH3_64bits(p, 4096) exactly (checked against xxhash.h on random and zero blocks). */
#include <stdint.h>
#include <string.h>
static const unsigned char X3_SECRET[192] __attribute__((aligned(16))) = {
  0xb8,0xfe,0x6c,0x39,0x23,0xa4,0x4b,0xbe,0x7c,0x01,0x81,0x2c,0xf7,0x21,0xad,0x1c,
  0xde,0xd4,0x6d,0xe9,0x83,0x90,0x97,0xdb,0x72,0x40,0xa4,0xa4,0xb7,0xb3,0x67,0x1f,
  0xcb,0x79,0xe6,0x4e,0xcc,0xc0,0xe5,0x78,0x82,0x5a,0xd0,0x7d,0xcc,0xff,0x72,0x21,
  0xb8,0x08,0x46,0x74,0xf7,0x43,0x24,0x8e,0xe0,0x35,0x90,0xe6,0x81,0x3a,0x26,0x4c,
  0x3c,0x28,0x52,0xbb,0x91,0xc3,0x00,0xcb,0x88,0xd0,0x65,0x8b,0x1b,0x53,0x2e,0xa3,
  0x71,0x64,0x48,0x97,0xa2,0x0d,0xf9,0x4e,0x38,0x19,0xef,0x46,0xa9,0xde,0xac,0xd8,
  0xa8,0xfa,0x76,0x3f,0xe3,0x9c,0x34,0x3f,0xf9,0xdc,0xbb,0xc7,0xc7,0x0b,0x4f,0x1d,
  0x8a,0x51,0xe0,0x4b,0xcd,0xb4,0x59,0x31,0xc8,0x9f,0x7e,0xc9,0xd9,0x78,0x73,0x64,
  0xea,0xc5,0xac,0x83,0x34,0xd3,0xeb,0xc3,0xc5,0x81,0xa0,0xff,0xfa,0x13,0x63,0xeb,
  0x17,0x0d,0xdd,0x51,0xb7,0xf0,0xda,0x49,0xd3,0x16,0x55,0x26,0x29,0xd4,0x68,0x9e,
  0x2b,0x16,0xbe,0x58,0x7d,0x47,0xa1,0xfc,0x8f,0xf8,0xb8,0xd1,0x7a,0xd0,0x31,0xce,
  0x45,0xcb,0x3a,0x8f,0x95,0x16,0x04,0x28,0xaf,0xd7,0xfb,0xca,0xbb,0x4b,0x40,0x7e,
};
#define X3_P32_1 0x9E3779B1U
#define X3_P32_2 0x85EBCA77U
#define X3_P32_3 0xC2B2AE3DU
#define X3_P64_1 0x9E3779B185EBCA87ULL
#define X3_P64_2 0xC2B2AE3D27D4EB4FULL
#define X3_P64_3 0x165667B19E3779F9ULL
#define X3_P64_4 0x85EBCA77C2B2AE63ULL
#define X3_P64_5 0x27D4EB2F165667C5ULL
static inline uint64_t x3_r64(const void *p) { uint64_t v; memcpy(&v, p, 8); return v; }
static inline uint64_t x3_fold(uint64_t a, uint64_t b) { __uint128_t m = (__uint128_t)a * b; return (uint64_t)m ^ (uint64_t)(m >> 64); }
static inline uint64_t x3_final(const uint64_t acc[8]) {
  uint64_t r = 4096ULL * X3_P64_1;
  for (int i = 0; i < 4; i++)
    r += x3_fold(acc[2 * i] ^ x3_r64(X3_SECRET + 11 + 16 * i), acc[2 * i + 1] ^ x3_r64(X3_SECRET + 11 + 16 * i + 8));
  r ^= r >> 37; r *= 0x165667919E3779F9ULL; r ^= r >> 32;
  return r;
}
#ifdef __wasm_simd128__
#include <wasm_simd128.h>
static inline void x3_acc512(v128_t a[4], const unsigned char *in, const unsigned char *s) {
  for (int j = 0; j < 4; j += 2) {
    v128_t d0 = wasm_v128_load(in + 16 * j), d1 = wasm_v128_load(in + 16 * j + 16);
    v128_t k0 = wasm_v128_xor(d0, wasm_v128_load(s + 16 * j)), k1 = wasm_v128_xor(d1, wasm_v128_load(s + 16 * j + 16));
    v128_t lo = wasm_i32x4_shuffle(k0, k1, 0, 2, 4, 6), hi = wasm_i32x4_shuffle(k0, k1, 1, 3, 5, 7);
    a[j] = wasm_i64x2_add(a[j], wasm_i64x2_add(wasm_u64x2_extmul_low_u32x4(lo, hi), wasm_i64x2_shuffle(d0, d0, 1, 0)));
    a[j + 1] = wasm_i64x2_add(a[j + 1], wasm_i64x2_add(wasm_u64x2_extmul_high_u32x4(lo, hi), wasm_i64x2_shuffle(d1, d1, 1, 0)));
  }
}
static inline void x3_scramble(v128_t a[4]) {
  const v128_t p = wasm_i32x4_splat((int32_t)X3_P32_1);
  for (int j = 0; j < 4; j++) {
    v128_t x = wasm_v128_xor(a[j], wasm_u64x2_shr(a[j], 47));
    x = wasm_v128_xor(x, wasm_v128_load(X3_SECRET + 128 + 16 * j));
    /* x * P32_1 (64 x 32 bit): lo*P + (hi*P << 32) */
    v128_t xlo = wasm_i32x4_shuffle(x, x, 0, 2, 0, 2), xhi = wasm_i32x4_shuffle(x, x, 1, 3, 1, 3);
    v128_t pl = wasm_u64x2_extmul_low_u32x4(xlo, p), ph = wasm_u64x2_extmul_low_u32x4(xhi, p);
    a[j] = wasm_i64x2_add(pl, wasm_i64x2_shl(ph, 32));
  }
}
static uint64_t x3_4096(const void *data) {
  const unsigned char *in = (const unsigned char *)data;
  v128_t a[4] = {wasm_u64x2_make(X3_P32_3, X3_P64_1), wasm_u64x2_make(X3_P64_2, X3_P64_3),
                 wasm_u64x2_make(X3_P64_4, X3_P32_2), wasm_u64x2_make(X3_P64_5, X3_P32_1)};
  for (int b = 0; b < 3; b++) {
    for (int n = 0; n < 16; n++) x3_acc512(a, in + b * 1024 + n * 64, X3_SECRET + n * 8);
    x3_scramble(a);
  }
  for (int n = 0; n < 15; n++) x3_acc512(a, in + 3072 + n * 64, X3_SECRET + n * 8);
  x3_acc512(a, in + 4096 - 64, X3_SECRET + 192 - 64 - 7);
  uint64_t acc[8];
  memcpy(acc, a, 64);
  return x3_final(acc);
}
#else
static inline void x3_acc512(uint64_t a[8], const unsigned char *in, const unsigned char *s) {
  for (int i = 0; i < 8; i++) {
    uint64_t d = x3_r64(in + 8 * i), k = d ^ x3_r64(s + 8 * i);
    a[i ^ 1] += d; a[i] += (k & 0xFFFFFFFFu) * (k >> 32);
  }
}
static uint64_t x3_4096(const void *data) {
  const unsigned char *in = (const unsigned char *)data;
  uint64_t a[8] = {X3_P32_3, X3_P64_1, X3_P64_2, X3_P64_3, X3_P64_4, X3_P32_2, X3_P64_5, X3_P32_1};
  for (int b = 0; b < 3; b++) {
    for (int n = 0; n < 16; n++) x3_acc512(a, in + b * 1024 + n * 64, X3_SECRET + n * 8);
    for (int i = 0; i < 8; i++) { uint64_t x = a[i]; x ^= x >> 47; x ^= x3_r64(X3_SECRET + 128 + 8 * i); a[i] = x * X3_P32_1; }
  }
  for (int n = 0; n < 15; n++) x3_acc512(a, in + 3072 + n * 64, X3_SECRET + n * 8);
  x3_acc512(a, in + 4096 - 64, X3_SECRET + 192 - 64 - 7);
  return x3_final(a);
}
#endif
