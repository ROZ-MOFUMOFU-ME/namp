#include <node.h>
#include <node_buffer.h>
#include <v8.h>
#include <stdint.h>
#include <nan.h>
#include <algorithm>
#include <deque>
#include <utility>

extern "C"
{
#include "allium.h"
#include "bcrypt.h"
#include "blake.h"
#include "blake2b.h"
#include "blake2s.h"
#include "blake3.h"
#include "c11.h"
#include "cryptonight.h"
#include "cryptonight_fast.h"
#include "fresh.h"
#include "fugue.h"
#include "gost.h"
#include "groestl.h"
#include "hefty1.h"
#include "hsr14.h"
#include "keccak.h"
#include "lbry.h"
#include "crypto/lyra2.h"
#include "lyra2re.h"
#include "lyra2z.h"
#include "lyra2z16m330.h"
#include "lyra2z330.h"
#include "minotaur.h"
#include "neoscrypt.h"
#include "nist5.h"
#include "phi1612.h"
#include "quark.h"
#include "qubit.h"
#include "scryptjane.h"
#include "scryptn.h"
#include "sha1.h"
#include "sha256.h"
#include "sha256d.h"
#include "sha512256d.h"
#include "shavite3.h"
#include "skein.h"
#include "skunk.h"
#include "skydoge.h"
#include "tribus.h"
#include "vipstar.h"
#include "sponge.h"
#include "whirlpoolx.h"
#include "x11.h"
#include "x13.h"
#include "x15.h"
#include "x16r.h"
#include "x16rt.h"
#include "x16rv2.h"
#include "x16s.h"
#include "x17.h"
#include "x21s.h"
#include "x22i.h"
#include "x25x.h"
#include "xevan.h"
#include "zr5.h"
#include "argon2/argon2.h"
#include "yespower/yespower.h"
}

#include "kawpow.hpp"
#include "ethash/ethash-internal.hpp"
#include "ethash/keccak.h"

// zr5.h defines a WIDTH macro, which would rewrite the template parameter of
// the same name inside the equihash headers; it is only meant for zr5's own
// translation unit.
#undef WIDTH
#include "equihash/equihash.h"
#include "boolberry.h"
#include "odo.h"

using namespace node;
using namespace Nan;
using namespace v8;

#define SET_BUFFER_RETURN(x, len) \
    info.GetReturnValue().Set(Nan::CopyBuffer(x, len).ToLocalChecked());

#define SET_BOOLEAN_RETURN(x) \
    info.GetReturnValue().Set(Nan::To<Boolean>(x).ToChecked());

#define RETURN_EXCEPT(msg) \
    return Nan::ThrowError(msg)

#define DECLARE_FUNC(x) \
    NAN_METHOD(x)

#define DECLARE_CALLBACK(name, hash, output_len)                          \
    DECLARE_FUNC(name)                                                    \
    {                                                                     \
                                                                          \
        if (info.Length() < 1)                                            \
            RETURN_EXCEPT("You must provide one argument.");              \
                                                                          \
        Local<Object> target = Nan::To<Object>(info[0]).ToLocalChecked(); \
                                                                          \
        if (!Buffer::HasInstance(target))                                 \
            RETURN_EXCEPT("Argument should be a buffer object.");         \
                                                                          \
        char *input = Buffer::Data(target);                               \
        char output[32];                                                  \
                                                                          \
        uint32_t input_len = Buffer::Length(target);                      \
                                                                          \
        hash(input, output, input_len);                                   \
                                                                          \
        SET_BUFFER_RETURN(output, output_len);                            \
    }

DECLARE_CALLBACK(allium, allium_hash, 32);
DECLARE_CALLBACK(bcrypt, bcrypt_hash, 32);
DECLARE_CALLBACK(blake, blake_hash, 32);
DECLARE_CALLBACK(blake2b, blake2b_hash, 32);
DECLARE_CALLBACK(blake2s, blake2s_hash, 32);
DECLARE_CALLBACK(blake3, blake3_hash, 32);
DECLARE_CALLBACK(c11, c11_hash, 32);
DECLARE_CALLBACK(fresh, fresh_hash, 32);
DECLARE_CALLBACK(fugue, fugue_hash, 32);
DECLARE_CALLBACK(gost, gost_hash, 32);
DECLARE_CALLBACK(groestl, groestl_hash, 32);
DECLARE_CALLBACK(groestlmyriad, groestlmyriad_hash, 32);
DECLARE_CALLBACK(hefty1, hefty1_hash, 32);
DECLARE_CALLBACK(hsr, hsr_hash, 32);
DECLARE_CALLBACK(keccak, keccak_hash, 32);
DECLARE_CALLBACK(lbry, lbry_hash, 32);
DECLARE_CALLBACK(lyra2re, lyra2re_hash, 32);
DECLARE_CALLBACK(lyra2re2, lyra2re_hash, 32);
DECLARE_CALLBACK(lyra2rev2, lyra2rev2_hash, 32);
DECLARE_CALLBACK(lyra2rev3, lyra2rev3_hash, 32);
DECLARE_CALLBACK(lyra2z, lyra2z_hash, 32);
DECLARE_CALLBACK(lyra2z16m330, lyra2z16m330_hash, 32);
DECLARE_CALLBACK(lyra2z330, lyra2z330_hash, 32);
DECLARE_CALLBACK(minotaur, minotaur_hash, 32);
DECLARE_CALLBACK(nist5, nist5_hash, 32);
DECLARE_CALLBACK(phi1612, phi1612_hash, 32);
DECLARE_CALLBACK(quark, quark_hash, 32);
DECLARE_CALLBACK(qubit, qubit_hash, 32);
DECLARE_CALLBACK(sha1, sha1_hash, 32);
DECLARE_CALLBACK(sha256d, sha256d_hash, 32);
DECLARE_CALLBACK(sha512256d, sha512256d_hash, 32);
DECLARE_CALLBACK(shavite3, shavite3_hash, 32);
DECLARE_CALLBACK(skein, skein_hash, 32);
DECLARE_CALLBACK(skunk, skunk_hash, 32);
DECLARE_CALLBACK(skydoge, skydoge_hash, 32);
DECLARE_CALLBACK(tribus, tribus_hash, 32);
DECLARE_CALLBACK(vipstar, vipstar_hash, 32);
DECLARE_CALLBACK(whirlpoolx, whirlpoolx_hash, 32);
DECLARE_CALLBACK(x11, x11_hash, 32);
DECLARE_CALLBACK(x13, x13_hash, 32);
DECLARE_CALLBACK(x15, x15_hash, 32);
DECLARE_CALLBACK(x16r, x16r_hash, 32);
DECLARE_CALLBACK(x16rt, x16rt_hash, 32);
DECLARE_CALLBACK(x16rv2, x16rv2_hash, 32);
DECLARE_CALLBACK(x16s, x16s_hash, 32);
DECLARE_CALLBACK(x17, x17_hash, 32);
DECLARE_CALLBACK(x21s, x21s_hash, 32);
DECLARE_CALLBACK(x22i, x22i_hash, 32);
DECLARE_CALLBACK(x25x, x25x_hash, 32);
DECLARE_CALLBACK(xevan, xevan_hash, 32);
DECLARE_CALLBACK(zr5, zr5_hash, 32);
DECLARE_CALLBACK(yespower, yespower_hash, 32);
DECLARE_CALLBACK(yespower_0_5_R8, yespower_0_5_R8_hash, 32);
DECLARE_CALLBACK(yespower_0_5_R16, yespower_0_5_R16_hash, 32);
DECLARE_CALLBACK(yespower_0_5_R24, yespower_0_5_R24_hash, 32);
DECLARE_CALLBACK(yespower_0_5_R32, yespower_0_5_R32_hash, 32);
DECLARE_CALLBACK(yespower_arwn, yespower_arwn_hash, 32);
DECLARE_CALLBACK(yespower_ic, yespower_ic_hash, 32);
DECLARE_CALLBACK(yespower_iots, yespower_iots_hash, 32);
DECLARE_CALLBACK(yespower_litb, yespower_litb_hash, 32);
DECLARE_CALLBACK(yespower_ltncg, yespower_ltncg_hash, 32);
DECLARE_CALLBACK(yespower_mgpc, yespower_mgpc_hash, 32);
DECLARE_CALLBACK(yespower_r16, yespower_r16_hash, 32);
DECLARE_CALLBACK(yespower_sugar, yespower_sugar_hash, 32);
DECLARE_CALLBACK(yespower_tide, yespower_tide_hash, 32);
DECLARE_CALLBACK(yespower_urx, yespower_urx_hash, 32);

DECLARE_FUNC(argon2d)
{
    if (info.Length() < 4)
        RETURN_EXCEPT("You must provide buffer to hash, T value, M value, and P value");

    Local<Object> target = Nan::To<Object>(info[0]).ToLocalChecked();

    if (!Buffer::HasInstance(target))
        RETURN_EXCEPT("Argument should be a buffer object.");

    unsigned int tValue = Nan::To<uint32_t>(info[1]).ToChecked();
    unsigned int mValue = Nan::To<uint32_t>(info[2]).ToChecked();
    unsigned int pValue = Nan::To<uint32_t>(info[3]).ToChecked();

    char *input = Buffer::Data(target);
    char output[32];

    uint32_t input_len = Buffer::Length(target);

    argon2d_hash_raw(tValue, mValue, pValue, input, input_len, input, input_len, output, 32);

    SET_BUFFER_RETURN(output, 32);
}

DECLARE_FUNC(argon2i)
{
    if (info.Length() < 4)
        RETURN_EXCEPT("You must provide buffer to hash, T value, M value, and P value");

    Local<Object> target = Nan::To<Object>(info[0]).ToLocalChecked();

    if (!Buffer::HasInstance(target))
        RETURN_EXCEPT("Argument should be a buffer object.");

    unsigned int tValue = Nan::To<uint32_t>(info[1]).ToChecked();
    unsigned int mValue = Nan::To<uint32_t>(info[2]).ToChecked();
    unsigned int pValue = Nan::To<uint32_t>(info[3]).ToChecked();

    char *input = Buffer::Data(target);
    char output[32];

    uint32_t input_len = Buffer::Length(target);

    argon2i_hash_raw(tValue, mValue, pValue, input, input_len, input, input_len, output, 32);

    SET_BUFFER_RETURN(output, 32);
}

DECLARE_FUNC(argon2id)
{

    if (info.Length() < 4)
        RETURN_EXCEPT("You must provide buffer to hash, T value, M value, and P value");

    Local<Object> target = Nan::To<Object>(info[0]).ToLocalChecked();

    if (!Buffer::HasInstance(target))
        RETURN_EXCEPT("Argument should be a buffer object.");

    unsigned int tValue = Nan::To<uint32_t>(info[1]).ToChecked();
    unsigned int mValue = Nan::To<uint32_t>(info[2]).ToChecked();
    unsigned int pValue = Nan::To<uint32_t>(info[3]).ToChecked();

    char *input = Buffer::Data(target);
    char output[32];

    uint32_t input_len = Buffer::Length(target);

    argon2id_hash_raw(tValue, mValue, pValue, input, input_len, input, input_len, output, 32);

    SET_BUFFER_RETURN(output, 32);
}

DECLARE_FUNC(scrypt)
{
    if (info.Length() < 3)
        RETURN_EXCEPT("You must provide buffer to hash, N value, and R value");

    Local<Object> target = Nan::To<Object>(info[0]).ToLocalChecked();

    if (!Buffer::HasInstance(target))
        RETURN_EXCEPT("Argument should be a buffer object.");

    unsigned int nValue = Nan::To<uint32_t>(info[1]).ToChecked();
    unsigned int rValue = Nan::To<uint32_t>(info[2]).ToChecked();

    char *input = Buffer::Data(target);
    char output[32];

    uint32_t input_len = Buffer::Length(target);

    scrypt_N_R_1_256(input, output, nValue, rValue, input_len);

    SET_BUFFER_RETURN(output, 32);
}

DECLARE_FUNC(neoscrypt)
{
    if (info.Length() < 2)
        RETURN_EXCEPT("You must provide two arguments");

    Local<Object> target = Nan::To<Object>(info[0]).ToLocalChecked();

    if (!Buffer::HasInstance(target))
        RETURN_EXCEPT("Argument should be a buffer object.");

    uint32_t profile = Nan::To<uint32_t>(info[1]).ToChecked();

    char *input = Buffer::Data(target);
    char output[32];

    uint32_t input_len = Buffer::Length(target);

    if (input_len < 80)
        RETURN_EXCEPT("Argument must be longer than 80 bytes");
    neoscrypt(input, output, profile);

    SET_BUFFER_RETURN(output, 32);
}

DECLARE_FUNC(scryptn)
{
    if (info.Length() < 2)
        RETURN_EXCEPT("You must provide buffer to hash and N factor.");

    Local<Object> target = Nan::To<Object>(info[0]).ToLocalChecked();

    if (!Buffer::HasInstance(target))
        RETURN_EXCEPT("Argument should be a buffer object.");

    unsigned int nFactor = Nan::To<uint32_t>(info[1]).ToChecked();

    char *input = Buffer::Data(target);
    char output[32];

    uint32_t input_len = Buffer::Length(target);

    // unsigned int N = 1 << (getNfactor(input) + 1);
    unsigned int N = 1 << nFactor;

    scrypt_N_R_1_256(input, output, N, 1, input_len); // hardcode for now to R=1 for now

    SET_BUFFER_RETURN(output, 32);
}

DECLARE_FUNC(scryptjane)
{
    if (info.Length() < 5)
        RETURN_EXCEPT("You must provide two argument: buffer, timestamp as number, and nChainStarTime as number, nMin, and nMax");

    Local<Object> target = Nan::To<Object>(info[0]).ToLocalChecked();

    if (!Buffer::HasInstance(target))
        RETURN_EXCEPT("First should be a buffer object.");

    int timestamp = Nan::To<int32_t>(info[1]).ToChecked();
    int nChainStartTime = Nan::To<int32_t>(info[2]).ToChecked();
    int nMin = Nan::To<int32_t>(info[3]).ToChecked();
    int nMax = Nan::To<int32_t>(info[4]).ToChecked();

    char *input = Buffer::Data(target);
    char output[32];

    uint32_t input_len = Buffer::Length(target);

    scryptjane_hash(input, input_len, (uint32_t *)output, GetNfactorJane(timestamp, nChainStartTime, nMin, nMax));

    SET_BUFFER_RETURN(output, 32);
}

DECLARE_FUNC(cryptonight)
{
    bool fast = false;
    uint32_t cn_variant = 0;
    uint64_t height = 0;

    if (info.Length() < 1)
        RETURN_EXCEPT("You must provide one argument.");

    if (info.Length() >= 2)
    {
        if (info[1]->IsBoolean())
            fast = Nan::To<bool>(info[1]).ToChecked();
        else if (info[1]->IsUint32())
            cn_variant = Nan::To<uint32_t>(info[1]).ToChecked();
        else
            RETURN_EXCEPT("Argument 2 should be a boolean or uint32_t");
    }

    if ((cn_variant == 4) && (info.Length() < 3))
    {
        RETURN_EXCEPT("You must provide Argument 3 (block height) for Cryptonight variant 4");
    }

    if (info.Length() >= 3)
    {
        if (info[2]->IsUint32())
            height = Nan::To<uint32_t>(info[2]).ToChecked();
        else
            RETURN_EXCEPT("Argument 3 should be uint32_t");
    }

    Local<Object> target = Nan::To<Object>(info[0]).ToLocalChecked();

    if (!Buffer::HasInstance(target))
        RETURN_EXCEPT("Argument should be a buffer object.");

    char *input = Buffer::Data(target);
    char output[32];

    uint32_t input_len = Buffer::Length(target);

    if (fast)
        cryptonight_fast_hash(input, output, input_len);
    else
    {
        if ((cn_variant == 1) && input_len < 43)
            RETURN_EXCEPT("Argument must be 43 bytes for monero variant 1");
        cryptonight_hash(input, output, input_len, cn_variant, height);
    }
    SET_BUFFER_RETURN(output, 32);
}
DECLARE_FUNC(cryptonightfast)
{
    bool fast = false;
    uint32_t cn_variant = 0;

    if (info.Length() < 1)
        RETURN_EXCEPT("You must provide one argument.");

    if (info.Length() >= 2)
    {
        if (info[1]->IsBoolean())
            fast = Nan::To<bool>(info[1]).ToChecked();
        else if (info[1]->IsUint32())
            cn_variant = Nan::To<uint32_t>(info[1]).ToChecked();
        else
            RETURN_EXCEPT("Argument 2 should be a boolean or uint32_t");
    }

    Local<Object> target = Nan::To<Object>(info[0]).ToLocalChecked();

    if (!Buffer::HasInstance(target))
        RETURN_EXCEPT("Argument should be a buffer object.");

    char *input = Buffer::Data(target);
    char output[32];

    uint32_t input_len = Buffer::Length(target);

    if (fast)
        cryptonightfast_fast_hash(input, output, input_len);
    else
    {
        if (cn_variant > 0 && input_len < 43)
            RETURN_EXCEPT("Argument must be 43 bytes for monero variant 1+");
        cryptonightfast_hash(input, output, input_len, cn_variant);
    }
    SET_BUFFER_RETURN(output, 32);
}
DECLARE_FUNC(boolberry)
{
    if (info.Length() < 2)
        RETURN_EXCEPT("You must provide two arguments.");

    Local<Object> target = Nan::To<Object>(info[0]).ToLocalChecked();
    Local<Object> target_spad = Nan::To<Object>(info[1]).ToLocalChecked();
    uint32_t height = 1;

    if (!Buffer::HasInstance(target))
        RETURN_EXCEPT("Argument 1 should be a buffer object.");

    if (!Buffer::HasInstance(target_spad))
        RETURN_EXCEPT("Argument 2 should be a buffer object.");

    if (info.Length() >= 3)
    {
        if (info[2]->IsUint32())
            height = Nan::To<uint32_t>(info[2]).ToChecked();
        else
            RETURN_EXCEPT("Argument 3 should be an unsigned integer.");
    }

    char *input = Buffer::Data(target);
    char *scratchpad = Buffer::Data(target_spad);
    char output[32];

    uint32_t input_len = Buffer::Length(target);
    uint64_t spad_len = Buffer::Length(target_spad);

    boolberry_hash(input, input_len, scratchpad, spad_len, output, height);

    SET_BUFFER_RETURN(output, 32);
}

DECLARE_FUNC(odo)
{
    if (info.Length() < 2)
        RETURN_EXCEPT("You must provide buffer to hash and key value");

    Local<Object> target = Nan::To<Object>(info[0]).ToLocalChecked();

    if (!Buffer::HasInstance(target))
        RETURN_EXCEPT("Argument should be a buffer object.");

    unsigned int keyValue = Nan::To<uint32_t>(info[1]).ToChecked();

    char *input = Buffer::Data(target);
    char output[32];

    uint32_t input_len = Buffer::Length(target);

    odo_hash(input, output, input_len, keyValue);

    SET_BUFFER_RETURN(output, 32);
}

DECLARE_FUNC(yespower_0_5_R8G)
{
    if (info.Length() < 1)
        RETURN_EXCEPT("You must provide one argument.");

    Local<Object> target = Nan::To<Object>(info[0]).ToLocalChecked();

    if (!Buffer::HasInstance(target))
        RETURN_EXCEPT("Argument should be a buffer object.");

    char *input = Buffer::Data(target);
    char output[32];

    uint32_t input_len = Buffer::Length(target);

    yespower_0_5_R8G_hash(input, input_len, output);

    SET_BUFFER_RETURN(output, 32);
}

/*
 * Epoch contexts hold the light cache (16 MB + 128 KB per epoch) and take a
 * second or more to build. A pool verifies a block candidate per share on a
 * small chain, and building the cache on every call stalled the event loop
 * for that long each time: work polling and job pushes queued behind it,
 * and miners kept solving headers the chain had left behind. The few most
 * recent epochs cover every chain a process serves.
 *
 * A context belongs to its epoch number, its seed and the dataset parents it
 * was made with (ethash_full_dataset_item_parents, which the caller sets): the
 * ProgPoW L1 cache in it is made of dataset items, so KawPow (512 parents)
 * cannot use the one of an Ethash coin (256) in the same epoch.
 *
 * The seed moves on every 30000 blocks on every Ethash chain. Etchash
 * (ECIP-1099) has epochs twice as long, so there it is the seed of twice the
 * epoch number; everywhere else seed_epoch is the epoch number.
 */
static const ethash::epoch_context *cached_epoch_context(int epoch_number, int seed_epoch)
{
    struct entry
    {
        int seed_epoch;
        int parents;
        ethash::epoch_context_ptr context;
    };
    static std::deque<entry> recent;
    for (size_t i = 0; i < recent.size(); i++)
    {
        if (recent[i].context->epoch_number == epoch_number && recent[i].seed_epoch == seed_epoch &&
            recent[i].parents == ethash_full_dataset_item_parents)
        {
            if (i > 0)
                std::swap(recent[0], recent[i]);
            return recent[0].context.get();
        }
    }
    ethash::epoch_context_ptr context = {
        ethash::generic::create_epoch_context(
            ethash::build_light_cache, epoch_number, false, seed_epoch),
        ethash_destroy_epoch_context};
    if (!context)
        return nullptr;
    recent.push_front({seed_epoch, ethash_full_dataset_item_parents, std::move(context)});
    while (recent.size() > 3)
        recent.pop_back();
    return recent[0].context.get();
}

DECLARE_FUNC(kawpow)
{
    if (info.Length() < 3)
        RETURN_EXCEPT("You must provide 3 arguments.");
    Local<Object> obj1 = Nan::To<Object>(info[0]).ToLocalChecked();
    Local<Object> obj2 = Nan::To<Object>(info[1]).ToLocalChecked();
    uint32_t height = 1;
    if (!Buffer::HasInstance(obj1))
        RETURN_EXCEPT("Argument 1 (header hash) should be a buffer object.");
    uint32_t obj1_len = Buffer::Length(obj1);
    if (obj1_len != 32)
        RETURN_EXCEPT("The header hash should be 32 bytes.");
    if (!Buffer::HasInstance(obj2))
        RETURN_EXCEPT("Argument 2 (nonce) should be a buffer object.");
    uint32_t obj2_len = Buffer::Length(obj2);
    if (obj2_len != 8)
        RETURN_EXCEPT("The nonce should be 8 bytes.");
    if (info[2]->IsUint32())
        height = Nan::To<uint32_t>(info[2]).ToChecked();
    else
        RETURN_EXCEPT("Argument 3 (height) should be an unsigned integer.");

    uint64_t nonce = 0;

    char *nonce_data = Buffer::Data(obj2);

    std::memcpy((uint8_t *)&nonce, nonce_data, 8);

    uint8_t *header_hash = (uint8_t *)Buffer::Data(obj1);
    ethash::hash256 hash = {};
    for (int i = 0; i < 32; i++)
    {
        hash.bytes[i] = header_hash[i];
    }

    char output[64];

    // KawPow semantics: 7500-block epochs, 512 dataset parents.
    ethash_full_dataset_item_parents = 512;
    const int epoch = ethash::get_epoch_number(height);
    const auto *context = cached_epoch_context(epoch, epoch);
    if (!context)
        RETURN_EXCEPT("Could not allocate the epoch context.");
    const auto result = progpow::k_hash(*context, height, hash, nonce);

    std::memcpy(output, result.final_hash.bytes, 32);
    std::memcpy(&output[32], result.mix_hash.bytes, 32);

    SET_BUFFER_RETURN(output, 64);
}

/*
 * Ethash (Ethereum/Ethereum Classic family, incl. VirBiCoin).
 *
 * A pool never needs the DAG: it verifies what miners submit. Two entry
 * points mirror how a pool checks a share —
 *
 *   ethash_verify_final(headerHash, mixHash, nonce, boundary) -> bool
 *       keccak-only, no cache: the cheap check that the submitted mix
 *       produces a hash under the share target.
 *   ethash_verify(headerHash, mixHash, nonce, boundary, epoch, seedEpoch?) -> bool
 *       full verification against the epoch's light cache: proves the mix
 *       itself was derived from the DAG, which the cheap check cannot.
 *
 * The caller passes the EPOCH NUMBER (height / epochLength), which gives the
 * sizes, and, where it is not the same, the epoch of the seed (height / 30000
 * at the start of the epoch): that is what makes Ethash (30000) and Etchash
 * (60000, ECIP-1099) share one implementation.
 */
static uint32_t seed_epoch_argument(Nan::NAN_METHOD_ARGS_TYPE info, int index, uint32_t epoch)
{
    return info[index]->IsUint32() ? Nan::To<uint32_t>(info[index]).ToChecked() : epoch;
}

DECLARE_FUNC(ethash_verify_final)
{
    if (info.Length() < 4)
        RETURN_EXCEPT("You must provide 4 arguments: headerHash, mixHash, nonce, boundary.");

    Local<Object> obj_header = Nan::To<Object>(info[0]).ToLocalChecked();
    Local<Object> obj_mix = Nan::To<Object>(info[1]).ToLocalChecked();
    Local<Object> obj_nonce = Nan::To<Object>(info[2]).ToLocalChecked();

    if (!Buffer::HasInstance(obj_header) || Buffer::Length(obj_header) != 32)
        RETURN_EXCEPT("Argument 1 (header hash) should be a 32-byte buffer.");
    if (!Buffer::HasInstance(obj_mix) || Buffer::Length(obj_mix) != 32)
        RETURN_EXCEPT("Argument 2 (mix hash) should be a 32-byte buffer.");
    if (!Buffer::HasInstance(obj_nonce) || Buffer::Length(obj_nonce) != 8)
        RETURN_EXCEPT("Argument 3 (nonce) should be an 8-byte buffer.");
    Local<Object> obj_bound = Nan::To<Object>(info[3]).ToLocalChecked();
    if (!Buffer::HasInstance(obj_bound) || Buffer::Length(obj_bound) != 32)
        RETURN_EXCEPT("Argument 4 (boundary) should be a 32-byte buffer.");

    ethash::hash256 header = {};
    ethash::hash256 mix = {};
    ethash::hash256 boundary = {};
    std::memcpy(header.bytes, Buffer::Data(obj_header), 32);
    std::memcpy(mix.bytes, Buffer::Data(obj_mix), 32);
    std::memcpy(boundary.bytes, Buffer::Data(obj_bound), 32);

    uint64_t nonce = 0;
    std::memcpy((uint8_t *)&nonce, Buffer::Data(obj_nonce), 8);

    const bool ok = ethash::verify_final_hash(header, mix, nonce, boundary);
    info.GetReturnValue().Set(Nan::New<v8::Boolean>(ok));
}

DECLARE_FUNC(ethash_verify)
{
    if (info.Length() < 5)
        RETURN_EXCEPT("You must provide 5 arguments: headerHash, mixHash, nonce, boundary, epoch.");

    Local<Object> obj_header = Nan::To<Object>(info[0]).ToLocalChecked();
    Local<Object> obj_mix = Nan::To<Object>(info[1]).ToLocalChecked();
    Local<Object> obj_nonce = Nan::To<Object>(info[2]).ToLocalChecked();
    Local<Object> obj_boundary = Nan::To<Object>(info[3]).ToLocalChecked();

    if (!Buffer::HasInstance(obj_header) || Buffer::Length(obj_header) != 32)
        RETURN_EXCEPT("Argument 1 (header hash) should be a 32-byte buffer.");
    if (!Buffer::HasInstance(obj_mix) || Buffer::Length(obj_mix) != 32)
        RETURN_EXCEPT("Argument 2 (mix hash) should be a 32-byte buffer.");
    if (!Buffer::HasInstance(obj_nonce) || Buffer::Length(obj_nonce) != 8)
        RETURN_EXCEPT("Argument 3 (nonce) should be an 8-byte buffer.");
    if (!Buffer::HasInstance(obj_boundary) || Buffer::Length(obj_boundary) != 32)
        RETURN_EXCEPT("Argument 4 (boundary) should be a 32-byte buffer.");
    if (!info[4]->IsUint32())
        RETURN_EXCEPT("Argument 5 (epoch) should be an unsigned integer.");

    ethash::hash256 header = {};
    ethash::hash256 mix = {};
    ethash::hash256 boundary = {};
    std::memcpy(header.bytes, Buffer::Data(obj_header), 32);
    std::memcpy(mix.bytes, Buffer::Data(obj_mix), 32);
    std::memcpy(boundary.bytes, Buffer::Data(obj_boundary), 32);

    uint64_t nonce = 0;
    std::memcpy((uint8_t *)&nonce, Buffer::Data(obj_nonce), 8);

    const uint32_t epoch = Nan::To<uint32_t>(info[4]).ToChecked();
    const uint32_t seed_epoch = seed_epoch_argument(info, 5, epoch);
    // Classic Ethash: 256 dataset parents (KawPow's 512 gives different mixes
    // — geth rejected nothing, our verifier rejected everything, and this
    // constant was the whole story).
    ethash_full_dataset_item_parents = 256;
    const auto *context = cached_epoch_context((int)epoch, (int)seed_epoch);
    if (!context)
        RETURN_EXCEPT("Could not allocate the epoch context.");
    const bool ok = ethash::e_verify(*context, header, mix, nonce, boundary);

    info.GetReturnValue().Set(Nan::New<v8::Boolean>(ok));
}

/*
 * Ethash mining hash: computes the mix and final hash for a nonce using the
 * epoch's light cache. A pool never needs this — it verifies — but miners and
 * the pool's own end-to-end tests do.
 */
DECLARE_FUNC(ethash_hash)
{
    if (info.Length() < 3)
        RETURN_EXCEPT("You must provide 3 arguments: headerHash, nonce, epoch.");

    Local<Object> obj_header = Nan::To<Object>(info[0]).ToLocalChecked();
    Local<Object> obj_nonce = Nan::To<Object>(info[1]).ToLocalChecked();

    if (!Buffer::HasInstance(obj_header) || Buffer::Length(obj_header) != 32)
        RETURN_EXCEPT("Argument 1 (header hash) should be a 32-byte buffer.");
    if (!Buffer::HasInstance(obj_nonce) || Buffer::Length(obj_nonce) != 8)
        RETURN_EXCEPT("Argument 2 (nonce) should be an 8-byte buffer.");
    if (!info[2]->IsUint32())
        RETURN_EXCEPT("Argument 3 (epoch) should be an unsigned integer.");

    ethash::hash256 header = {};
    std::memcpy(header.bytes, Buffer::Data(obj_header), 32);

    uint64_t nonce = 0;
    std::memcpy((uint8_t *)&nonce, Buffer::Data(obj_nonce), 8);

    const uint32_t epoch = Nan::To<uint32_t>(info[2]).ToChecked();
    const uint32_t seed_epoch = seed_epoch_argument(info, 3, epoch);
    ethash_full_dataset_item_parents = 256;
    const auto *context = cached_epoch_context((int)epoch, (int)seed_epoch);
    if (!context)
        RETURN_EXCEPT("Could not allocate the epoch context.");
    const auto result = ethash::e_hash(*context, header, nonce);

    char output[64];
    std::memcpy(output, result.final_hash.bytes, 32);
    std::memcpy(&output[32], result.mix_hash.bytes, 32);
    SET_BUFFER_RETURN(output, 64);
}

/*
 * Equihash solution verification (Zcash family: Zcash, Komodo, Horizen,
 * Bitcoin Gold, …).
 *
 * Unlike a nonce-based algorithm, an Equihash miner submits a variable-length
 * *solution* — 1344 bytes for the (200,9) parameter set — and the pool checks
 * that it really is a Wagner solution for the header: indices ordered and
 * distinct, and every round's XOR collision holding. That check is the whole
 * proof of work, so it happens for every share.
 *
 *   equihash_verify(header, solution, personalization, n, k) -> bool
 *
 * The personalization string is per chain ("ZcashPoW", "ZcashPoW" for Koto,
 * "BgoldPoW" for Bitcoin Gold, …) and is mixed into the blake2b state, which
 * is what keeps solutions from being valid across chains.
 *
 * Ported from equihashverify (MIT, Joshua Yabut) — the verifier Z-NOMP and
 * S-NOMP used, i.e. this pool's own lineage.
 */
DECLARE_FUNC(equihash_verify)
{
    if (info.Length() < 5)
        RETURN_EXCEPT(
            "You must provide 5 arguments: header, solution, personalization, n, k.");

    Local<Object> obj_header = Nan::To<Object>(info[0]).ToLocalChecked();
    Local<Object> obj_solution = Nan::To<Object>(info[1]).ToLocalChecked();

    if (!Buffer::HasInstance(obj_header))
        RETURN_EXCEPT("Argument 1 (header) should be a buffer object.");
    if (!Buffer::HasInstance(obj_solution))
        RETURN_EXCEPT("Argument 2 (solution) should be a buffer object.");
    if (!info[2]->IsString())
        RETURN_EXCEPT("Argument 3 (personalization) should be a string.");
    if (!info[3]->IsUint32() || !info[4]->IsUint32())
        RETURN_EXCEPT("Arguments 4 and 5 (n, k) should be unsigned integers.");

    const uint32_t n = Nan::To<uint32_t>(info[3]).ToChecked();
    const uint32_t k = Nan::To<uint32_t>(info[4]).ToChecked();
    if (k >= n || (n % 8) != 0 || ((n / (k + 1)) + 1) >= 64)
        RETURN_EXCEPT("Unsupported equihash parameters.");

    Nan::Utf8String personalization(info[2]);

    const char *header = Buffer::Data(obj_header);
    const uint32_t header_len = Buffer::Length(obj_header);
    const uint8_t *solution_data = (const uint8_t *)Buffer::Data(obj_solution);
    const std::vector<unsigned char> solution(
        solution_data, solution_data + Buffer::Length(obj_solution));

    blake2b_state state;
    EhInitialiseState(n, k, &state, *personalization);
    eh_blake2b_update(&state, (const unsigned char *)header, header_len);

    bool isValid = false;
    EhIsValidSolution(n, k, &state, solution, isValid);

    info.GetReturnValue().Set(Nan::New<v8::Boolean>(isValid));
}

/*
 * Ethash final hash (keccak only, no cache): two keccaks over
 * (header || nonce_le) and (seed || mix). Cheap enough to run per share —
 * pools use it to report the difficulty a share actually achieved.
 */
DECLARE_FUNC(ethash_final_hash)
{
    if (info.Length() < 3)
        RETURN_EXCEPT("You must provide 3 arguments: headerHash, mixHash, nonce.");

    Local<Object> obj_header = Nan::To<Object>(info[0]).ToLocalChecked();
    Local<Object> obj_mix = Nan::To<Object>(info[1]).ToLocalChecked();
    Local<Object> obj_nonce = Nan::To<Object>(info[2]).ToLocalChecked();

    if (!Buffer::HasInstance(obj_header) || Buffer::Length(obj_header) != 32)
        RETURN_EXCEPT("Argument 1 (header hash) should be a 32-byte buffer.");
    if (!Buffer::HasInstance(obj_mix) || Buffer::Length(obj_mix) != 32)
        RETURN_EXCEPT("Argument 2 (mix hash) should be a 32-byte buffer.");
    if (!Buffer::HasInstance(obj_nonce) || Buffer::Length(obj_nonce) != 8)
        RETURN_EXCEPT("Argument 3 (nonce) should be an 8-byte little-endian buffer.");

    uint8_t seed_input[40];
    std::memcpy(seed_input, Buffer::Data(obj_header), 32);
    std::memcpy(&seed_input[32], Buffer::Data(obj_nonce), 8);
    const union ethash_hash512 seed = ethash_keccak512(seed_input, sizeof(seed_input));

    uint8_t final_input[96];
    std::memcpy(final_input, seed.bytes, 64);
    std::memcpy(&final_input[64], Buffer::Data(obj_mix), 32);
    const union ethash_hash256 final_hash = ethash_keccak256(final_input, sizeof(final_input));

    char output[32];
    std::memcpy(output, final_hash.bytes, 32);
    SET_BUFFER_RETURN(output, 32);
}

NAN_MODULE_INIT(init)
{
    NAN_EXPORT(target, allium);
    NAN_EXPORT(target, argon2d);
    NAN_EXPORT(target, argon2i);
    NAN_EXPORT(target, argon2id);
    NAN_EXPORT(target, bcrypt);
    NAN_EXPORT(target, blake);
    NAN_EXPORT(target, blake2b);
    NAN_EXPORT(target, blake2s);
    NAN_EXPORT(target, blake3);
    NAN_EXPORT(target, boolberry);
    NAN_EXPORT(target, kawpow);
    NAN_EXPORT(target, ethash_verify_final);
    NAN_EXPORT(target, ethash_verify);
    NAN_EXPORT(target, ethash_hash);
    NAN_EXPORT(target, ethash_final_hash);
    NAN_EXPORT(target, equihash_verify);
    NAN_EXPORT(target, c11);
    NAN_EXPORT(target, cryptonight);
    NAN_EXPORT(target, cryptonightfast);
    NAN_EXPORT(target, fresh);
    NAN_EXPORT(target, fugue);
    NAN_EXPORT(target, gost);
    NAN_EXPORT(target, groestl);
    NAN_EXPORT(target, groestlmyriad);
    NAN_EXPORT(target, hefty1);
    NAN_EXPORT(target, hsr);
    NAN_EXPORT(target, keccak);
    NAN_EXPORT(target, lbry);
    NAN_EXPORT(target, lyra2re);
    NAN_EXPORT(target, lyra2re2);
    NAN_EXPORT(target, lyra2rev2);
    NAN_EXPORT(target, lyra2rev3);
    NAN_EXPORT(target, lyra2z);
    NAN_EXPORT(target, lyra2z16m330);
    NAN_EXPORT(target, lyra2z330);
    NAN_EXPORT(target, minotaur);
    NAN_EXPORT(target, neoscrypt);
    NAN_EXPORT(target, nist5);
    NAN_EXPORT(target, odo);
    NAN_EXPORT(target, phi1612);
    NAN_EXPORT(target, quark);
    NAN_EXPORT(target, qubit);
    NAN_EXPORT(target, scrypt);
    NAN_EXPORT(target, scryptjane);
    NAN_EXPORT(target, scryptn);
    NAN_EXPORT(target, sha1);
    NAN_EXPORT(target, sha256d);
    NAN_EXPORT(target, sha512256d);
    NAN_EXPORT(target, shavite3);
    NAN_EXPORT(target, skein);
    NAN_EXPORT(target, skunk);
    NAN_EXPORT(target, skydoge);
    NAN_EXPORT(target, tribus);
    NAN_EXPORT(target, vipstar);
    NAN_EXPORT(target, whirlpoolx);
    NAN_EXPORT(target, x11);
    NAN_EXPORT(target, x13);
    NAN_EXPORT(target, x15);
    NAN_EXPORT(target, x16r);
    NAN_EXPORT(target, x16rt);
    NAN_EXPORT(target, x16rv2);
    NAN_EXPORT(target, x16s);
    NAN_EXPORT(target, x17);
    NAN_EXPORT(target, x21s);
    NAN_EXPORT(target, x22i);
    NAN_EXPORT(target, x25x);
    NAN_EXPORT(target, xevan);
    NAN_EXPORT(target, zr5);
    NAN_EXPORT(target, yespower);
    NAN_EXPORT(target, yespower_0_5_R8);
    NAN_EXPORT(target, yespower_0_5_R8G);
    NAN_EXPORT(target, yespower_0_5_R16);
    NAN_EXPORT(target, yespower_0_5_R24);
    NAN_EXPORT(target, yespower_0_5_R32);
    NAN_EXPORT(target, yespower_arwn);
    NAN_EXPORT(target, yespower_ic);
    NAN_EXPORT(target, yespower_iots);
    NAN_EXPORT(target, yespower_litb);
    NAN_EXPORT(target, yespower_ltncg);
    NAN_EXPORT(target, yespower_mgpc);
    NAN_EXPORT(target, yespower_r16);
    NAN_EXPORT(target, yespower_sugar);
    NAN_EXPORT(target, yespower_tide);
    NAN_EXPORT(target, yespower_urx);
}

NAN_MODULE_WORKER_ENABLED(multihashing, init);
