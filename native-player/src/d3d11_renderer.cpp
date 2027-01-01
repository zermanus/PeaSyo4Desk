#include "d3d11_renderer.h"

#include <algorithm>
#include <avrt.h>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <d3dcompiler.h>
#include <dwmapi.h>
#include <shellapi.h>
#include <windowsx.h>

#ifndef WM_DPICHANGED
#define WM_DPICHANGED 0x02E0
#endif

using Microsoft::WRL::ComPtr;

namespace peasyo::native {

namespace {

constexpr wchar_t kWindowClassName[] = L"PeaSyoNativeD3D11Window";

// Compact 5x7 ASCII bitmap font (chars 32..126, 95 glyphs, 5 bytes/cols or 7 rows)
// Each glyph has 7 rows, 5 LSB bits per row (bit4 = leftmost pixel).
constexpr uint8_t kFont5x7[95][7] = {
    {0x00,0x00,0x00,0x00,0x00,0x00,0x00}, // ' '
    {0x04,0x04,0x04,0x04,0x04,0x00,0x04}, // '!'
    {0x0A,0x0A,0x0A,0x00,0x00,0x00,0x00}, // '"'
    {0x0A,0x0A,0x1F,0x0A,0x1F,0x0A,0x0A}, // '#'
    {0x04,0x0F,0x14,0x0E,0x05,0x1E,0x04}, // '$'
    {0x18,0x19,0x02,0x04,0x08,0x13,0x03}, // '%'
    {0x0C,0x12,0x14,0x08,0x15,0x12,0x0D}, // '&'
    {0x04,0x04,0x08,0x00,0x00,0x00,0x00}, // '''
    {0x02,0x04,0x08,0x08,0x08,0x04,0x02}, // '('
    {0x08,0x04,0x02,0x02,0x02,0x04,0x08}, // ')'
    {0x00,0x04,0x15,0x0E,0x15,0x04,0x00}, // '*'
    {0x00,0x04,0x04,0x1F,0x04,0x04,0x00}, // '+'
    {0x00,0x00,0x00,0x00,0x04,0x04,0x08}, // ','
    {0x00,0x00,0x00,0x1F,0x00,0x00,0x00}, // '-'
    {0x00,0x00,0x00,0x00,0x00,0x0C,0x0C}, // '.'
    {0x00,0x01,0x02,0x04,0x08,0x10,0x00}, // '/'
    {0x0E,0x11,0x13,0x15,0x19,0x11,0x0E}, // '0'
    {0x04,0x0C,0x04,0x04,0x04,0x04,0x0E}, // '1'
    {0x0E,0x11,0x01,0x06,0x08,0x10,0x1F}, // '2'
    {0x1F,0x02,0x04,0x02,0x01,0x11,0x0E}, // '3'
    {0x02,0x06,0x0A,0x12,0x1F,0x02,0x02}, // '4'
    {0x1F,0x10,0x1E,0x01,0x01,0x11,0x0E}, // '5'
    {0x06,0x08,0x10,0x1E,0x11,0x11,0x0E}, // '6'
    {0x1F,0x01,0x02,0x04,0x08,0x08,0x08}, // '7'
    {0x0E,0x11,0x11,0x0E,0x11,0x11,0x0E}, // '8'
    {0x0E,0x11,0x11,0x0F,0x01,0x02,0x0C}, // '9'
    {0x00,0x0C,0x0C,0x00,0x0C,0x0C,0x00}, // ':'
    {0x00,0x0C,0x0C,0x00,0x0C,0x04,0x08}, // ';'
    {0x02,0x04,0x08,0x10,0x08,0x04,0x02}, // '<'
    {0x00,0x00,0x1F,0x00,0x1F,0x00,0x00}, // '='
    {0x08,0x04,0x02,0x01,0x02,0x04,0x08}, // '>'
    {0x0E,0x11,0x01,0x02,0x04,0x00,0x04}, // '?'
    {0x0E,0x11,0x01,0x0D,0x15,0x15,0x0E}, // '@'
    {0x0E,0x11,0x11,0x1F,0x11,0x11,0x11}, // 'A'
    {0x1E,0x11,0x11,0x1E,0x11,0x11,0x1E}, // 'B'
    {0x0E,0x11,0x10,0x10,0x10,0x11,0x0E}, // 'C'
    {0x1C,0x12,0x11,0x11,0x11,0x12,0x1C}, // 'D'
    {0x1F,0x10,0x10,0x1E,0x10,0x10,0x1F}, // 'E'
    {0x1F,0x10,0x10,0x1E,0x10,0x10,0x10}, // 'F'
    {0x0E,0x11,0x10,0x17,0x11,0x11,0x0F}, // 'G'
    {0x11,0x11,0x11,0x1F,0x11,0x11,0x11}, // 'H'
    {0x0E,0x04,0x04,0x04,0x04,0x04,0x0E}, // 'I'
    {0x07,0x02,0x02,0x02,0x02,0x12,0x0C}, // 'J'
    {0x11,0x12,0x14,0x18,0x14,0x12,0x11}, // 'K'
    {0x10,0x10,0x10,0x10,0x10,0x10,0x1F}, // 'L'
    {0x11,0x1B,0x15,0x15,0x11,0x11,0x11}, // 'M'
    {0x11,0x19,0x15,0x13,0x11,0x11,0x11}, // 'N'
    {0x0E,0x11,0x11,0x11,0x11,0x11,0x0E}, // 'O'
    {0x1E,0x11,0x11,0x1E,0x10,0x10,0x10}, // 'P'
    {0x0E,0x11,0x11,0x11,0x15,0x12,0x0D}, // 'Q'
    {0x1E,0x11,0x11,0x1E,0x14,0x12,0x11}, // 'R'
    {0x0F,0x10,0x10,0x0E,0x01,0x01,0x1E}, // 'S'
    {0x1F,0x04,0x04,0x04,0x04,0x04,0x04}, // 'T'
    {0x11,0x11,0x11,0x11,0x11,0x11,0x0E}, // 'U'
    {0x11,0x11,0x11,0x11,0x11,0x0A,0x04}, // 'V'
    {0x11,0x11,0x11,0x15,0x15,0x15,0x0A}, // 'W'
    {0x11,0x11,0x0A,0x04,0x0A,0x11,0x11}, // 'X'
    {0x11,0x11,0x0A,0x04,0x04,0x04,0x04}, // 'Y'
    {0x1F,0x01,0x02,0x04,0x08,0x10,0x1F}, // 'Z'
    {0x0E,0x08,0x08,0x08,0x08,0x08,0x0E}, // '['
    {0x00,0x10,0x08,0x04,0x02,0x01,0x00}, // '\'
    {0x0E,0x02,0x02,0x02,0x02,0x02,0x0E}, // ']'
    {0x04,0x0A,0x11,0x00,0x00,0x00,0x00}, // '^'
    {0x00,0x00,0x00,0x00,0x00,0x00,0x1F}, // '_'
    {0x08,0x04,0x02,0x00,0x00,0x00,0x00}, // '`'
    {0x00,0x00,0x0E,0x01,0x0F,0x11,0x0F}, // 'a'
    {0x10,0x10,0x16,0x19,0x11,0x11,0x1E}, // 'b'
    {0x00,0x00,0x0E,0x10,0x10,0x11,0x0E}, // 'c'
    {0x01,0x01,0x0D,0x13,0x11,0x11,0x0F}, // 'd'
    {0x00,0x00,0x0E,0x11,0x1F,0x10,0x0E}, // 'e'
    {0x06,0x09,0x08,0x1C,0x08,0x08,0x08}, // 'f'
    {0x00,0x0F,0x11,0x11,0x0F,0x01,0x0E}, // 'g'
    {0x10,0x10,0x16,0x19,0x11,0x11,0x11}, // 'h'
    {0x04,0x00,0x0C,0x04,0x04,0x04,0x0E}, // 'i'
    {0x02,0x00,0x06,0x02,0x02,0x12,0x0C}, // 'j'
    {0x10,0x10,0x12,0x14,0x18,0x14,0x12}, // 'k'
    {0x0C,0x04,0x04,0x04,0x04,0x04,0x0E}, // 'l'
    {0x00,0x00,0x1A,0x15,0x15,0x11,0x11}, // 'm'
    {0x00,0x00,0x16,0x19,0x11,0x11,0x11}, // 'n'
    {0x00,0x00,0x0E,0x11,0x11,0x11,0x0E}, // 'o'
    {0x00,0x00,0x1E,0x11,0x1E,0x10,0x10}, // 'p'
    {0x00,0x00,0x0D,0x13,0x0F,0x01,0x01}, // 'q'
    {0x00,0x00,0x16,0x19,0x10,0x10,0x10}, // 'r'
    {0x00,0x00,0x0E,0x10,0x0E,0x01,0x1E}, // 's'
    {0x08,0x08,0x1C,0x08,0x08,0x09,0x06}, // 't'
    {0x00,0x00,0x11,0x11,0x11,0x13,0x0D}, // 'u'
    {0x00,0x00,0x11,0x11,0x11,0x0A,0x04}, // 'v'
    {0x00,0x00,0x11,0x11,0x15,0x15,0x0A}, // 'w'
    {0x00,0x00,0x11,0x0A,0x04,0x0A,0x11}, // 'x'
    {0x00,0x00,0x11,0x11,0x0F,0x01,0x0E}, // 'y'
    {0x00,0x00,0x1F,0x02,0x04,0x08,0x1F}, // 'z'
    {0x02,0x04,0x04,0x08,0x04,0x04,0x02}, // '{'
    {0x04,0x04,0x04,0x00,0x04,0x04,0x04}, // '|'
    {0x08,0x04,0x04,0x02,0x04,0x04,0x08}, // '}'
    {0x00,0x00,0x08,0x15,0x02,0x00,0x00}, // '~'
};

constexpr int kFontAtlasCols = 16;
constexpr int kFontAtlasRows = 6;
constexpr int kGlyphW = 5;
constexpr int kGlyphH = 7;
constexpr int kCellW = 6;
constexpr int kCellH = 8;
constexpr int kAtlasW = kFontAtlasCols * kCellW;
constexpr int kAtlasH = kFontAtlasRows * kCellH;

const char* kVideoVS = R"(
cbuffer VideoCB : register(b0) {
    float2 uvScale;
    float2 uvOffset;
    float2 posScale;
    float brightness;
    float pad;
};

struct VSOut {
    float4 pos : SV_POSITION;
    float2 uv : TEXCOORD0;
};

VSOut main(uint vid : SV_VertexID) {
    static const float2 kPositions[6] = {
        float2(-1.0,  1.0),
        float2( 1.0,  1.0),
        float2(-1.0, -1.0),
        float2(-1.0, -1.0),
        float2( 1.0,  1.0),
        float2( 1.0, -1.0),
    };
    static const float2 kUvs[6] = {
        float2(0.0, 0.0),
        float2(1.0, 0.0),
        float2(0.0, 1.0),
        float2(0.0, 1.0),
        float2(1.0, 0.0),
        float2(1.0, 1.0),
    };
    VSOut o;
    o.pos = float4(kPositions[vid] * posScale, 0.0, 1.0);
    o.uv = kUvs[vid] * uvScale + uvOffset;
    return o;
}
)";

const char* kNv12PS = R"(
cbuffer VideoCB : register(b0) {
    float2 uvScale;
    float2 uvOffset;
    float2 posScale;
    float brightness;
    float pad;
};

Texture2D<float> texY : register(t0);
Texture2D<float2> texUV : register(t1);
SamplerState sampLinear : register(s0);

float4 main(float4 pos : SV_POSITION, float2 uv : TEXCOORD0) : SV_TARGET {
    float2 clampedUv = clamp(uv, uvOffset, uvOffset + uvScale);
    float y = texY.Sample(sampLinear, clampedUv);
    float2 c = texUV.Sample(sampLinear, clampedUv) - float2(0.5, 0.5);

    // BT.709 limited-range YUV -> RGB
    float yl = max(y - 0.062745098, 0.0) * 1.16438356;
    float3 rgb;
    rgb.r = yl + 1.79274107 * c.y;
    rgb.g = yl - 0.21324861 * c.x - 0.53290933 * c.y;
    rgb.b = yl + 2.11240179 * c.x;

    return float4(saturate(rgb * brightness), 1.0);
}
)";

const char* kP010PS = R"(
cbuffer VideoCB : register(b0) {
    float2 uvScale;
    float2 uvOffset;
    float2 posScale;
    float brightness;
    float pad;
};

Texture2D<float> texY : register(t0);
Texture2D<float2> texUV : register(t1);
SamplerState sampLinear : register(s0);

float3 pqToLinear(float3 value) {
    const float m1 = 0.1593017578125;
    const float m2 = 78.84375;
    const float c1 = 0.8359375;
    const float c2 = 18.8515625;
    const float c3 = 18.6875;

    float3 powered = pow(max(value, 0.0), 1.0 / m2);
    float3 num = max(powered - c1, 0.0);
    float3 den = max(c2 - c3 * powered, 1e-6);
    return pow(num / den, 1.0 / m1);
}

// ITU-R BT.2390-10 EETF in ST.2084 PQ space (1000-nit mastering -> 203-nit SDR reference white)
float bt2390EetfPq(float ePq) {
    const float kPqLw = 0.751827096247041;    // ST.2084 PQ(1000 / 10000)
    const float kPqLmax = 0.5806888810416109; // ST.2084 PQ(203 / 10000)
    const float kMaxLum = kPqLmax / kPqLw;
    const float kKs = 1.5 * kMaxLum - 0.5;

    float e1 = saturate(ePq / kPqLw);
    if (e1 <= kKs) {
        return e1 * kPqLw;
    }

    float t = (e1 - kKs) / (1.0 - kKs);
    float t2 = t * t;
    float t3 = t2 * t;
    float p = (2.0 * t3 - 3.0 * t2 + 1.0) * kKs +
              (t3 - 2.0 * t2 + t) * (1.0 - kKs) +
              (-2.0 * t3 + 3.0 * t2) * kMaxLum;
    return p * kPqLw;
}

float3 bt2020ToBt709(float3 c) {
    return float3(
        1.6604910 * c.r - 0.5876411 * c.g - 0.0728499 * c.b,
       -0.1245505 * c.r + 1.1328999 * c.g - 0.0083494 * c.b,
       -0.0181508 * c.r - 0.1005789 * c.g + 1.1187297 * c.b
    );
}

float3 linearToSrgb(float3 value) {
    float3 lo = value * 12.92;
    float3 hi = 1.055 * pow(max(value, 0.0), 1.0 / 2.4) - 0.055;
    return lerp(lo, hi, step(0.0031308, value));
}

float4 main(float4 pos : SV_POSITION, float2 uv : TEXCOORD0) : SV_TARGET {
    float2 clampedUv = clamp(uv, uvOffset, uvOffset + uvScale);
    // P010 stores 10-bit sample in top 10 bits of 16-bit UNORM
    float yNorm = texY.Sample(sampLinear, clampedUv);
    float2 uvNorm = texUV.Sample(sampLinear, clampedUv);

    float y10 = yNorm * 65535.0 / 64.0;
    float u10 = uvNorm.x * 65535.0 / 64.0;
    float v10 = uvNorm.y * 65535.0 / 64.0;

    float y = saturate((y10 - 64.0) / 876.0);
    float cb = clamp((u10 - 512.0) / 896.0, -0.5, 0.5);
    float cr = clamp((v10 - 512.0) / 896.0, -0.5, 0.5);

    // BT.2020 limited-range YCbCr -> ST.2084 PQ RGB
    float3 pqRgb = saturate(float3(
        y + 1.4746 * cr,
        y - 0.164553 * cb - 0.571353 * cr,
        y + 1.8814 * cb
    ));

    float3 linear2020 = pqToLinear(pqRgb);
    float maxRgb = max(linear2020.r, max(linear2020.g, linear2020.b));
    float3 mapped2020 = float3(0.0, 0.0, 0.0);
    if (maxRgb > 1e-7) {
        float peakPq = max(pqRgb.r, max(pqRgb.g, pqRgb.b));
        float targetPq = bt2390EetfPq(peakPq);
        float targetLinear = pqToLinear(float3(targetPq, targetPq, targetPq)).r;
        float scale = (targetLinear * (10000.0 / 203.0)) / maxRgb;
        mapped2020 = linear2020 * scale;
    }

    // BT.2020 -> BT.709 (sRGB) gamut conversion with luminance-preserving gamut clip
    float3 linear709 = bt2020ToBt709(mapped2020);
    float minC = min(linear709.r, min(linear709.g, linear709.b));
    if (minC < 0.0) {
        float luma709 = max(dot(linear709, float3(0.2126, 0.7152, 0.0722)), 0.0);
        float t = saturate(luma709 / max(luma709 - minC, 1e-6));
        linear709 = lerp(float3(luma709, luma709, luma709), linear709, t);
    }
    float maxC = max(linear709.r, max(linear709.g, linear709.b));
    if (maxC > 1.0) {
        linear709 /= maxC;
    }

    float3 srgb = linearToSrgb(saturate(linear709 * max(brightness, 0.0)));
    return float4(srgb, 1.0);
}
)";

const char* kP010HdrPS = R"(
cbuffer VideoCB : register(b0) {
    float2 uvScale;
    float2 uvOffset;
    float2 posScale;
    float brightness;
    float pad;
};

Texture2D<float> texY : register(t0);
Texture2D<float2> texUV : register(t1);
SamplerState sampLinear : register(s0);

float3 pqToLinear(float3 value) {
    const float m1 = 0.1593017578125;
    const float m2 = 78.84375;
    const float c1 = 0.8359375;
    const float c2 = 18.8515625;
    const float c3 = 18.6875;

    float3 powered = pow(max(value, 0.0), 1.0 / m2);
    float3 num = max(powered - c1, 0.0);
    float3 den = max(c2 - c3 * powered, 1e-6);
    return pow(num / den, 1.0 / m1);
}

float3 linearToPq(float3 value) {
    const float m1 = 0.1593017578125;
    const float m2 = 78.84375;
    const float c1 = 0.8359375;
    const float c2 = 18.8515625;
    const float c3 = 18.6875;

    float3 lm1 = pow(saturate(value), m1);
    float3 num = c1 + c2 * lm1;
    float3 den = 1.0 + c3 * lm1;
    return pow(num / den, m2);
}

float4 main(float4 pos : SV_POSITION, float2 uv : TEXCOORD0) : SV_TARGET {
    float2 clampedUv = clamp(uv, uvOffset, uvOffset + uvScale);
    float yNorm = texY.Sample(sampLinear, clampedUv);
    float2 uvNorm = texUV.Sample(sampLinear, clampedUv);

    float y10 = yNorm * 65535.0 / 64.0;
    float u10 = uvNorm.x * 65535.0 / 64.0;
    float v10 = uvNorm.y * 65535.0 / 64.0;

    float y = saturate((y10 - 64.0) / 876.0);
    float cb = clamp((u10 - 512.0) / 896.0, -0.5, 0.5);
    float cr = clamp((v10 - 512.0) / 896.0, -0.5, 0.5);

    // BT.2020 limited-range YCbCr -> ST.2084 PQ RGB (native HDR10 passthrough)
    float3 pqRgb = saturate(float3(
        y + 1.4746 * cr,
        y - 0.164553 * cb - 0.571353 * cr,
        y + 1.8814 * cb
    ));

    if (abs(brightness - 1.0) <= 0.001) {
        return float4(pqRgb, 1.0);
    }
    return float4(linearToPq(pqToLinear(pqRgb) * max(brightness, 0.0)), 1.0);
}
)";

const char* kNv12HdrPS = R"(
cbuffer VideoCB : register(b0) {
    float2 uvScale;
    float2 uvOffset;
    float2 posScale;
    float brightness;
    float pad;
};

Texture2D<float> texY : register(t0);
Texture2D<float2> texUV : register(t1);
SamplerState sampLinear : register(s0);

float3 srgbToLinear(float3 value) {
    float3 lo = value / 12.92;
    float3 hi = pow(max((value + 0.055) / 1.055, 0.0), 2.4);
    return lerp(lo, hi, step(0.04045, value));
}

float3 bt709ToBt2020(float3 c) {
    return float3(
        0.6274040 * c.r + 0.3292820 * c.g + 0.0433136 * c.b,
        0.0690970 * c.r + 0.9195400 * c.g + 0.0113612 * c.b,
        0.0163916 * c.r + 0.0880132 * c.g + 0.8955950 * c.b
    );
}

float3 linearToPq(float3 value) {
    const float m1 = 0.1593017578125;
    const float m2 = 78.84375;
    const float c1 = 0.8359375;
    const float c2 = 18.8515625;
    const float c3 = 18.6875;

    float3 lm1 = pow(saturate(value), m1);
    return pow((c1 + c2 * lm1) / (1.0 + c3 * lm1), m2);
}

float4 main(float4 pos : SV_POSITION, float2 uv : TEXCOORD0) : SV_TARGET {
    float2 clampedUv = clamp(uv, uvOffset, uvOffset + uvScale);
    float y = texY.Sample(sampLinear, clampedUv);
    float2 c = texUV.Sample(sampLinear, clampedUv) - float2(0.5, 0.5);

    float yl = max(y - 0.062745098, 0.0) * 1.16438356;
    float3 rgb;
    rgb.r = yl + 1.79274107 * c.y;
    rgb.g = yl - 0.21324861 * c.x - 0.53290933 * c.y;
    rgb.b = yl + 2.11240179 * c.x;

    float3 linear709 = srgbToLinear(saturate(rgb * brightness));
    float3 linear2020 = saturate(bt709ToBt2020(linear709)) * (203.0 / 10000.0);
    return float4(linearToPq(linear2020), 1.0);
}
)";

const char* kHudHdrPS = R"(
Texture2D<float> fontTex : register(t0);
SamplerState fontSamp : register(s0);

struct PSIn {
    float4 pos : SV_POSITION;
    float2 uv : TEXCOORD0;
    float4 color : COLOR0;
};

float3 srgbToLinear(float3 value) {
    float3 lo = value / 12.92;
    float3 hi = pow(max((value + 0.055) / 1.055, 0.0), 2.4);
    return lerp(lo, hi, step(0.04045, value));
}

float3 bt709ToBt2020(float3 c) {
    return float3(
        0.6274040 * c.r + 0.3292820 * c.g + 0.0433136 * c.b,
        0.0690970 * c.r + 0.9195400 * c.g + 0.0113612 * c.b,
        0.0163916 * c.r + 0.0880132 * c.g + 0.8955950 * c.b
    );
}

float3 linearToPq(float3 value) {
    const float m1 = 0.1593017578125;
    const float m2 = 78.84375;
    const float c1 = 0.8359375;
    const float c2 = 18.8515625;
    const float c3 = 18.6875;

    float3 lm1 = pow(saturate(value), m1);
    return pow((c1 + c2 * lm1) / (1.0 + c3 * lm1), m2);
}

float4 main(PSIn p) : SV_TARGET {
    float alpha = (p.uv.x < 0.0) ? p.color.a : (p.color.a * fontTex.Sample(fontSamp, p.uv));
    float3 linear2020 = saturate(bt709ToBt2020(srgbToLinear(saturate(p.color.rgb)))) * (203.0 / 10000.0);
    return float4(linearToPq(linear2020), alpha);
}
)";

const char* kHudVS = R"(
struct VSIn {
    float2 pos : POSITION;
    float2 uv : TEXCOORD0;
    float4 color : COLOR0;
};

struct VSOut {
    float4 pos : SV_POSITION;
    float2 uv : TEXCOORD0;
    float4 color : COLOR0;
};

VSOut main(VSIn v) {
    VSOut o;
    o.pos = float4(v.pos, 0.0, 1.0);
    o.uv = v.uv;
    o.color = v.color;
    return o;
}
)";

const char* kHudPS = R"(
Texture2D<float> fontTex : register(t0);
SamplerState fontSamp : register(s0);

struct PSIn {
    float4 pos : SV_POSITION;
    float2 uv : TEXCOORD0;
    float4 color : COLOR0;
};

float4 main(PSIn p) : SV_TARGET {
    // Negative uv.x denotes solid color quad
    if (p.uv.x < 0.0) {
        return p.color;
    }
    float a = fontTex.Sample(fontSamp, p.uv);
    return float4(p.color.rgb, p.color.a * a);
}
)";

std::string wideToUtf8(const wchar_t* wide) {
    if (!wide || !wide[0]) return {};
    int needed = WideCharToMultiByte(CP_UTF8, 0, wide, -1, nullptr, 0, nullptr, nullptr);
    if (needed <= 1) return {};
    std::string out(needed - 1, '\0');
    WideCharToMultiByte(CP_UTF8, 0, wide, -1, out.data(), needed, nullptr, nullptr);
    return out;
}

uint32_t queryMonitorRefreshRate(HMONITOR monitor) {
    MONITORINFOEXW mi = {};
    mi.cbSize = sizeof(mi);
    if (monitor && GetMonitorInfoW(monitor, &mi)) {
        DEVMODEW dm = {};
        dm.dmSize = sizeof(dm);
        if (EnumDisplaySettingsW(mi.szDevice, ENUM_CURRENT_SETTINGS, &dm) && dm.dmDisplayFrequency > 0) {
            return dm.dmDisplayFrequency;
        }
    }
    return 60;
}

bool queryMonitorHdrEnabled(HMONITOR targetMonitor, DXGI_OUTPUT_DESC1* outDesc = nullptr) {
    ComPtr<IDXGIFactory6> factory;
    if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(factory.GetAddressOf())))) {
        return false;
    }

    bool foundMatch = false;
    bool hdrEnabled = false;
    DXGI_OUTPUT_DESC1 firstDesc = {};
    bool hasFirst = false;

    for (UINT a = 0; ; ++a) {
        ComPtr<IDXGIAdapter1> adapter;
        if (FAILED(factory->EnumAdapters1(a, adapter.GetAddressOf()))) {
            break;
        }
        for (UINT o = 0; ; ++o) {
            ComPtr<IDXGIOutput> output;
            if (FAILED(adapter->EnumOutputs(o, output.GetAddressOf()))) {
                break;
            }
            ComPtr<IDXGIOutput6> output6;
            if (FAILED(output.As(&output6))) {
                continue;
            }
            DXGI_OUTPUT_DESC1 desc1 = {};
            if (FAILED(output6->GetDesc1(&desc1))) {
                continue;
            }
            if (!hasFirst) {
                firstDesc = desc1;
                hasFirst = true;
            }
            if (targetMonitor && desc1.Monitor == targetMonitor) {
                foundMatch = true;
                hdrEnabled = (desc1.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020);
                if (outDesc) *outDesc = desc1;
                return hdrEnabled;
            }
        }
    }

    if (!foundMatch && hasFirst) {
        hdrEnabled = (firstDesc.ColorSpace == DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020);
        if (outDesc) *outDesc = firstDesc;
    }
    return hdrEnabled;
}

uint32_t queryWindowDpi(HWND hwnd) {
    using GetDpiForWindowFn = UINT(WINAPI*)(HWND);
    static GetDpiForWindowFn fn = []() -> GetDpiForWindowFn {
        HMODULE user32 = GetModuleHandleW(L"user32.dll");
        if (!user32) return nullptr;
        return reinterpret_cast<GetDpiForWindowFn>(GetProcAddress(user32, "GetDpiForWindow"));
    }();
    if (fn && hwnd) {
        UINT dpi = fn(hwnd);
        if (dpi >= 72 && dpi <= 480) {
            return static_cast<uint32_t>(dpi);
        }
    }
    return 96;
}

HICON loadHostExeIcon() {
    wchar_t exePath[MAX_PATH] = {};
    if (GetModuleFileNameW(nullptr, exePath, MAX_PATH) > 0) {
        HICON icon = ExtractIconW(GetModuleHandleW(nullptr), exePath, 0);
        if (icon && reinterpret_cast<uintptr_t>(icon) > 1) {
            return icon;
        }
    }
    return LoadIconW(nullptr, IDI_APPLICATION);
}

HRESULT compileHlsl(const char* src, const char* entry, const char* target, ID3DBlob** outBlob, std::string& errorOut) {
    ComPtr<ID3DBlob> errors;
    HRESULT hr = D3DCompile(
        src,
        std::strlen(src),
        nullptr,
        nullptr,
        nullptr,
        entry,
        target,
        D3DCOMPILE_OPTIMIZATION_LEVEL3,
        0,
        outBlob,
        errors.GetAddressOf()
    );
    if (FAILED(hr)) {
        char buf[512] = {};
        if (errors && errors->GetBufferSize() > 0) {
            errorOut = std::string(static_cast<const char*>(errors->GetBufferPointer()), errors->GetBufferSize());
        } else {
            std::snprintf(buf, sizeof(buf), "D3DCompile(%s/%s) failed: 0x%08X", entry, target, static_cast<unsigned>(hr));
            errorOut = buf;
        }
    }
    return hr;
}

std::string formatHr(const char* prefix, HRESULT hr) {
    char buf[256] = {};
    std::snprintf(buf, sizeof(buf), "%s (HRESULT=0x%08X)", prefix, static_cast<unsigned>(hr));
    return buf;
}

} // namespace

D3D11Renderer::D3D11Renderer() {
    frameReadyEvent_ = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    initDoneEvent_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
}

D3D11Renderer::~D3D11Renderer() {
    stop();
    shutdown();
    if (frameReadyEvent_) {
        CloseHandle(frameReadyEvent_);
        frameReadyEvent_ = nullptr;
    }
    if (initDoneEvent_) {
        CloseHandle(initDoneEvent_);
        initDoneEvent_ = nullptr;
    }
}

D3D11ProbeInfo D3D11Renderer::probeCapabilities() {
    D3D11ProbeInfo info;

    ComPtr<IDXGIFactory6> factory;
    if (FAILED(CreateDXGIFactory1(IID_PPV_ARGS(factory.GetAddressOf())))) {
        return info;
    }

    ComPtr<IDXGIAdapter1> adapter;
    if (SUCCEEDED(factory->EnumAdapters1(0, adapter.GetAddressOf()))) {
        DXGI_ADAPTER_DESC1 desc = {};
        if (SUCCEEDED(adapter->GetDesc1(&desc))) {
            info.adapterName = wideToUtf8(desc.Description);
        }
    }

    BOOL allowTearing = FALSE;
    ComPtr<IDXGIFactory5> factory5;
    if (SUCCEEDED(factory.As(&factory5))) {
        if (SUCCEEDED(factory5->CheckFeatureSupport(DXGI_FEATURE_PRESENT_ALLOW_TEARING, &allowTearing, sizeof(allowTearing)))) {
            info.tearingSupported = (allowTearing == TRUE);
        }
    }

    HMONITOR monitor = MonitorFromPoint(POINT{0, 0}, MONITOR_DEFAULTTOPRIMARY);
    info.refreshRateHz = queryMonitorRefreshRate(monitor);
    info.hdrDisplaySupported = queryMonitorHdrEnabled(monitor, nullptr);

    ComPtr<ID3D11Device> dev;
    ComPtr<ID3D11DeviceContext> ctx;
    D3D_FEATURE_LEVEL fl = D3D_FEATURE_LEVEL_11_0;
    D3D_FEATURE_LEVEL levels[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0 };
    UINT flags = D3D11_CREATE_DEVICE_VIDEO_SUPPORT | D3D11_CREATE_DEVICE_BGRA_SUPPORT;
    HRESULT hr = D3D11CreateDevice(
        nullptr,
        D3D_DRIVER_TYPE_HARDWARE,
        nullptr,
        flags,
        levels,
        static_cast<UINT>(std::size(levels)),
        D3D11_SDK_VERSION,
        dev.GetAddressOf(),
        &fl,
        ctx.GetAddressOf()
    );
    if (FAILED(hr)) {
        hr = D3D11CreateDevice(
            nullptr,
            D3D_DRIVER_TYPE_HARDWARE,
            nullptr,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            levels,
            static_cast<UINT>(std::size(levels)),
            D3D11_SDK_VERSION,
            dev.GetAddressOf(),
            &fl,
            ctx.GetAddressOf()
        );
    }

    info.ok = SUCCEEDED(hr);
    return info;
}

bool D3D11Renderer::testShaderCompilation(std::string& errorOut) {
    ComPtr<ID3DBlob> blob;
    if (FAILED(compileHlsl(kVideoVS, "main", "vs_5_0", blob.ReleaseAndGetAddressOf(), errorOut))) return false;
    if (FAILED(compileHlsl(kNv12PS, "main", "ps_5_0", blob.ReleaseAndGetAddressOf(), errorOut))) return false;
    if (FAILED(compileHlsl(kP010PS, "main", "ps_5_0", blob.ReleaseAndGetAddressOf(), errorOut))) return false;
    if (FAILED(compileHlsl(kP010HdrPS, "main", "ps_5_0", blob.ReleaseAndGetAddressOf(), errorOut))) return false;
    if (FAILED(compileHlsl(kNv12HdrPS, "main", "ps_5_0", blob.ReleaseAndGetAddressOf(), errorOut))) return false;
    if (FAILED(compileHlsl(kHudVS, "main", "vs_5_0", blob.ReleaseAndGetAddressOf(), errorOut))) return false;
    if (FAILED(compileHlsl(kHudPS, "main", "ps_5_0", blob.ReleaseAndGetAddressOf(), errorOut))) return false;
    if (FAILED(compileHlsl(kHudHdrPS, "main", "ps_5_0", blob.ReleaseAndGetAddressOf(), errorOut))) return false;
    return true;
}

bool D3D11Renderer::testP010HdrRenderReadback(std::string& detailOut) {
    D3D11Renderer r;
    VideoStreamConfig cfg;
    cfg.width = 64;
    cfg.height = 64;
    cfg.fps = 60;
    cfg.codec = VideoCodec::H265_HDR;
    if (!r.initDevice(cfg, detailOut)) {
        return false;
    }

    constexpr uint32_t kW = 64;
    constexpr uint32_t kH = 64;
    constexpr size_t kYElems = kW * kH;
    constexpr size_t kUvElems = kW * (kH / 2);

    std::vector<uint16_t> slice0(kYElems + kUvElems, 0);
    std::vector<uint16_t> slice1(kYElems + kUvElems, 0);
    std::fill_n(slice1.data(), kYElems, static_cast<uint16_t>(502u << 6));
    for (size_t i = 0; i < kUvElems; i += 2) {
        slice1[kYElems + i] = static_cast<uint16_t>(333u << 6);
        slice1[kYElems + i + 1] = static_cast<uint16_t>(691u << 6);
    }

    D3D11_TEXTURE2D_DESC srcDesc = {};
    srcDesc.Width = kW;
    srcDesc.Height = kH;
    srcDesc.MipLevels = 1;
    srcDesc.ArraySize = 2;
    srcDesc.Format = DXGI_FORMAT_P010;
    srcDesc.SampleDesc.Count = 1;
    srcDesc.Usage = D3D11_USAGE_DEFAULT;
    srcDesc.BindFlags = D3D11_BIND_SHADER_RESOURCE;

    D3D11_SUBRESOURCE_DATA initData[2] = {};
    initData[0].pSysMem = slice0.data();
    initData[0].SysMemPitch = kW * sizeof(uint16_t);
    initData[1].pSysMem = slice1.data();
    initData[1].SysMemPitch = kW * sizeof(uint16_t);

    ComPtr<ID3D11Texture2D> srcTex;
    HRESULT hr = r.device_->CreateTexture2D(&srcDesc, initData, srcTex.GetAddressOf());
    if (FAILED(hr)) {
        detailOut = formatHr("CreateTexture2D(P010 array) failed", hr);
        r.shutdown();
        return false;
    }

    if (!r.submitDecodedGpuFrame(srcTex.Get(), 1, kW, kH, kW, kH, 0, 0, DXGI_FORMAT_P010, 0, 0, 0)) {
        detailOut = "submitDecodedGpuFrame(P010) returned false";
        r.shutdown();
        return false;
    }

    int slotIdx = r.latestSlot_.load();
    if (slotIdx < 0 || !r.slots_[slotIdx].srvY || !r.slots_[slotIdx].srvUV) {
        detailOut = "Submitted P010 slot missing SRVs";
        r.shutdown();
        return false;
    }

    D3D11_TEXTURE2D_DESC rtDesc = {};
    rtDesc.Width = kW;
    rtDesc.Height = kH;
    rtDesc.MipLevels = 1;
    rtDesc.ArraySize = 1;
    rtDesc.Format = DXGI_FORMAT_R10G10B10A2_UNORM;
    rtDesc.SampleDesc.Count = 1;
    rtDesc.Usage = D3D11_USAGE_DEFAULT;
    rtDesc.BindFlags = D3D11_BIND_RENDER_TARGET;

    ComPtr<ID3D11Texture2D> rtTex;
    hr = r.device_->CreateTexture2D(&rtDesc, nullptr, rtTex.GetAddressOf());
    if (FAILED(hr)) {
        detailOut = formatHr("CreateTexture2D(HDR10 RT) failed", hr);
        r.shutdown();
        return false;
    }

    ComPtr<ID3D11RenderTargetView> rtView;
    hr = r.device_->CreateRenderTargetView(rtTex.Get(), nullptr, rtView.GetAddressOf());
    if (FAILED(hr)) {
        detailOut = formatHr("CreateRenderTargetView(HDR10) failed", hr);
        r.shutdown();
        return false;
    }

    D3D11_TEXTURE2D_DESC stageDesc = rtDesc;
    stageDesc.Usage = D3D11_USAGE_STAGING;
    stageDesc.BindFlags = 0;
    stageDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;

    ComPtr<ID3D11Texture2D> stageTex;
    hr = r.device_->CreateTexture2D(&stageDesc, nullptr, stageTex.GetAddressOf());
    if (FAILED(hr)) {
        detailOut = formatHr("CreateTexture2D(HDR10 staging) failed", hr);
        r.shutdown();
        return false;
    }

    VideoConstantBuffer cb = {};
    cb.uvScale[0] = 1.0f;
    cb.uvScale[1] = 1.0f;
    cb.uvOffset[0] = 0.0f;
    cb.uvOffset[1] = 0.0f;
    cb.posScale[0] = 0.5f;
    cb.posScale[1] = 1.0f;
    cb.brightness = 1.0f;

    uint32_t centerPacked = 0;
    uint32_t barPacked = 0;
    bool mappedOk = false;

    {
        std::lock_guard<std::mutex> ctxLock(r.contextMutex_);
        D3D11_MAPPED_SUBRESOURCE cbMap = {};
        if (SUCCEEDED(r.context_->Map(r.videoCB_.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &cbMap))) {
            std::memcpy(cbMap.pData, &cb, sizeof(cb));
            r.context_->Unmap(r.videoCB_.Get(), 0);
        } else {
            detailOut = "Map(videoCB) failed";
            r.shutdown();
            return false;
        }

        const float black[4] = { 0.0f, 0.0f, 0.0f, 1.0f };
        ID3D11RenderTargetView* rtvPtr = rtView.Get();
        r.context_->OMSetRenderTargets(1, &rtvPtr, nullptr);
        r.context_->ClearRenderTargetView(rtvPtr, black);

        D3D11_VIEWPORT vp = { 0.0f, 0.0f, static_cast<float>(kW), static_cast<float>(kH), 0.0f, 1.0f };
        r.context_->RSSetViewports(1, &vp);
        r.context_->RSSetState(r.rasterizerState_.Get());

        r.context_->IASetInputLayout(nullptr);
        r.context_->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        r.context_->VSSetShader(r.videoVS_.Get(), nullptr, 0);
        r.context_->VSSetConstantBuffers(0, 1, r.videoCB_.GetAddressOf());
        r.context_->PSSetShader(r.p010HdrPS_.Get(), nullptr, 0);
        r.context_->PSSetConstantBuffers(0, 1, r.videoCB_.GetAddressOf());
        ID3D11ShaderResourceView* srvs[2] = { r.slots_[slotIdx].srvY.Get(), r.slots_[slotIdx].srvUV.Get() };
        r.context_->PSSetShaderResources(0, 2, srvs);
        r.context_->PSSetSamplers(0, 1, r.linearSampler_.GetAddressOf());
        r.context_->OMSetBlendState(nullptr, nullptr, 0xffffffff);
        r.context_->Draw(6, 0);

        ID3D11ShaderResourceView* nullSrvs[2] = { nullptr, nullptr };
        r.context_->PSSetShaderResources(0, 2, nullSrvs);
        r.context_->OMSetRenderTargets(0, nullptr, nullptr);

        r.context_->CopyResource(stageTex.Get(), rtTex.Get());

        D3D11_MAPPED_SUBRESOURCE readMap = {};
        hr = r.context_->Map(stageTex.Get(), 0, D3D11_MAP_READ, 0, &readMap);
        if (SUCCEEDED(hr) && readMap.pData) {
            const uint8_t* base = static_cast<const uint8_t*>(readMap.pData);
            const uint32_t* row32 = reinterpret_cast<const uint32_t*>(base + static_cast<size_t>(32) * readMap.RowPitch);
            centerPacked = row32[32];
            barPacked = row32[4];
            r.context_->Unmap(stageTex.Get(), 0);
            mappedOk = true;
        }
    }

    r.shutdown();

    if (!mappedOk) {
        detailOut = formatHr("Map(HDR10 staging) failed", hr);
        return false;
    }

    const uint32_t cr = centerPacked & 0x3FFu;
    const uint32_t cg = (centerPacked >> 10) & 0x3FFu;
    const uint32_t cbVal = (centerPacked >> 20) & 0x3FFu;
    const uint32_t ca = (centerPacked >> 30) & 0x3u;
    const uint32_t br = barPacked & 0x3FFu;
    const uint32_t bg = (barPacked >> 10) & 0x3FFu;
    const uint32_t bb = (barPacked >> 20) & 0x3FFu;
    const uint32_t ba = (barPacked >> 30) & 0x3u;

    char buf[160] = {};
    std::snprintf(
        buf, sizeof(buf),
        "center10=(%u,%u,%u,%u) letterbox10=(%u,%u,%u,%u)",
        cr, cg, cbVal, ca, br, bg, bb, ba
    );
    detailOut = buf;

    const bool centerOk = (cr >= 795 && cr <= 830 && cg >= 415 && cg <= 442 && cbVal >= 115 && cbVal <= 140 && ca == 3);
    const bool barOk = (br == 0 && bg == 0 && bb == 0 && ba == 3);
    return centerOk && barOk;
}

bool D3D11Renderer::testP010SdrRenderReadback(std::string& detailOut) {
    D3D11Renderer r;
    VideoStreamConfig cfg;
    cfg.width = 64;
    cfg.height = 64;
    cfg.fps = 60;
    cfg.codec = VideoCodec::H265_HDR;
    if (!r.initDevice(cfg, detailOut)) {
        return false;
    }

    constexpr uint32_t kW = 64;
    constexpr uint32_t kH = 64;
    constexpr size_t kYElems = kW * kH;
    constexpr size_t kUvElems = kW * (kH / 2);

    // 100-nit pure sRGB red encoded as BT.2020 ST.2084 PQ limited-range P010
    std::vector<uint16_t> slice0(kYElems + kUvElems, 0);
    std::vector<uint16_t> slice1(kYElems + kUvElems, 0);
    std::fill_n(slice1.data(), kYElems, static_cast<uint16_t>(341u << 6));
    for (size_t i = 0; i < kUvElems; i += 2) {
        slice1[kYElems + i] = static_cast<uint16_t>(446u << 6);
        slice1[kYElems + i + 1] = static_cast<uint16_t>(601u << 6);
    }

    D3D11_TEXTURE2D_DESC srcDesc = {};
    srcDesc.Width = kW;
    srcDesc.Height = kH;
    srcDesc.MipLevels = 1;
    srcDesc.ArraySize = 2;
    srcDesc.Format = DXGI_FORMAT_P010;
    srcDesc.SampleDesc.Count = 1;
    srcDesc.Usage = D3D11_USAGE_DEFAULT;
    srcDesc.BindFlags = D3D11_BIND_SHADER_RESOURCE;

    D3D11_SUBRESOURCE_DATA initData[2] = {};
    initData[0].pSysMem = slice0.data();
    initData[0].SysMemPitch = kW * sizeof(uint16_t);
    initData[1].pSysMem = slice1.data();
    initData[1].SysMemPitch = kW * sizeof(uint16_t);

    ComPtr<ID3D11Texture2D> srcTex;
    HRESULT hr = r.device_->CreateTexture2D(&srcDesc, initData, srcTex.GetAddressOf());
    if (FAILED(hr)) {
        detailOut = formatHr("CreateTexture2D(P010 SDR array) failed", hr);
        r.shutdown();
        return false;
    }

    if (!r.submitDecodedGpuFrame(srcTex.Get(), 1, kW, kH, kW, kH, 0, 0, DXGI_FORMAT_P010, 0, 0, 0)) {
        detailOut = "submitDecodedGpuFrame(P010 SDR) returned false";
        r.shutdown();
        return false;
    }

    int slotIdx = r.latestSlot_.load();
    if (slotIdx < 0 || !r.slots_[slotIdx].srvY || !r.slots_[slotIdx].srvUV) {
        detailOut = "Submitted P010 SDR slot missing SRVs";
        r.shutdown();
        return false;
    }

    D3D11_TEXTURE2D_DESC rtDesc = {};
    rtDesc.Width = kW;
    rtDesc.Height = kH;
    rtDesc.MipLevels = 1;
    rtDesc.ArraySize = 1;
    rtDesc.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    rtDesc.SampleDesc.Count = 1;
    rtDesc.Usage = D3D11_USAGE_DEFAULT;
    rtDesc.BindFlags = D3D11_BIND_RENDER_TARGET;

    ComPtr<ID3D11Texture2D> rtTex;
    hr = r.device_->CreateTexture2D(&rtDesc, nullptr, rtTex.GetAddressOf());
    if (FAILED(hr)) {
        detailOut = formatHr("CreateTexture2D(P010 SDR RT) failed", hr);
        r.shutdown();
        return false;
    }

    ComPtr<ID3D11RenderTargetView> rtView;
    hr = r.device_->CreateRenderTargetView(rtTex.Get(), nullptr, rtView.GetAddressOf());
    if (FAILED(hr)) {
        detailOut = formatHr("CreateRenderTargetView(P010 SDR) failed", hr);
        r.shutdown();
        return false;
    }

    D3D11_TEXTURE2D_DESC stageDesc = rtDesc;
    stageDesc.Usage = D3D11_USAGE_STAGING;
    stageDesc.BindFlags = 0;
    stageDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;

    ComPtr<ID3D11Texture2D> stageTex;
    hr = r.device_->CreateTexture2D(&stageDesc, nullptr, stageTex.GetAddressOf());
    if (FAILED(hr)) {
        detailOut = formatHr("CreateTexture2D(P010 SDR staging) failed", hr);
        r.shutdown();
        return false;
    }

    VideoConstantBuffer cb = {};
    cb.uvScale[0] = 1.0f;
    cb.uvScale[1] = 1.0f;
    cb.uvOffset[0] = 0.0f;
    cb.uvOffset[1] = 0.0f;
    cb.posScale[0] = 0.5f;
    cb.posScale[1] = 1.0f;
    cb.brightness = 1.0f;

    uint8_t center[4] = {};
    uint8_t bar[4] = {};
    bool mappedOk = false;

    {
        std::lock_guard<std::mutex> ctxLock(r.contextMutex_);
        D3D11_MAPPED_SUBRESOURCE cbMap = {};
        if (SUCCEEDED(r.context_->Map(r.videoCB_.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &cbMap))) {
            std::memcpy(cbMap.pData, &cb, sizeof(cb));
            r.context_->Unmap(r.videoCB_.Get(), 0);
        } else {
            detailOut = "Map(videoCB) failed";
            r.shutdown();
            return false;
        }

        const float black[4] = { 0.0f, 0.0f, 0.0f, 1.0f };
        ID3D11RenderTargetView* rtvPtr = rtView.Get();
        r.context_->OMSetRenderTargets(1, &rtvPtr, nullptr);
        r.context_->ClearRenderTargetView(rtvPtr, black);

        D3D11_VIEWPORT vp = { 0.0f, 0.0f, static_cast<float>(kW), static_cast<float>(kH), 0.0f, 1.0f };
        r.context_->RSSetViewports(1, &vp);
        r.context_->RSSetState(r.rasterizerState_.Get());

        r.context_->IASetInputLayout(nullptr);
        r.context_->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        r.context_->VSSetShader(r.videoVS_.Get(), nullptr, 0);
        r.context_->VSSetConstantBuffers(0, 1, r.videoCB_.GetAddressOf());
        r.context_->PSSetShader(r.p010PS_.Get(), nullptr, 0);
        r.context_->PSSetConstantBuffers(0, 1, r.videoCB_.GetAddressOf());
        ID3D11ShaderResourceView* srvs[2] = { r.slots_[slotIdx].srvY.Get(), r.slots_[slotIdx].srvUV.Get() };
        r.context_->PSSetShaderResources(0, 2, srvs);
        r.context_->PSSetSamplers(0, 1, r.linearSampler_.GetAddressOf());
        r.context_->OMSetBlendState(nullptr, nullptr, 0xffffffff);
        r.context_->Draw(6, 0);

        ID3D11ShaderResourceView* nullSrvs[2] = { nullptr, nullptr };
        r.context_->PSSetShaderResources(0, 2, nullSrvs);
        r.context_->OMSetRenderTargets(0, nullptr, nullptr);

        r.context_->CopyResource(stageTex.Get(), rtTex.Get());

        D3D11_MAPPED_SUBRESOURCE readMap = {};
        hr = r.context_->Map(stageTex.Get(), 0, D3D11_MAP_READ, 0, &readMap);
        if (SUCCEEDED(hr) && readMap.pData) {
            const uint8_t* base = static_cast<const uint8_t*>(readMap.pData);
            const uint8_t* row32 = base + static_cast<size_t>(32) * readMap.RowPitch;
            std::memcpy(center, row32 + 32 * 4, 4);
            std::memcpy(bar, row32 + 4 * 4, 4);
            r.context_->Unmap(stageTex.Get(), 0);
            mappedOk = true;
        }
    }

    r.shutdown();

    if (!mappedOk) {
        detailOut = formatHr("Map(P010 SDR staging) failed", hr);
        return false;
    }

    char buf[160] = {};
    std::snprintf(
        buf, sizeof(buf),
        "center=(%u,%u,%u,%u) letterbox=(%u,%u,%u,%u)",
        center[0], center[1], center[2], center[3],
        bar[0], bar[1], bar[2], bar[3]
    );
    detailOut = buf;

    const bool centerOk = (center[0] >= 175 && center[0] <= 198 && center[1] <= 8 && center[2] <= 8 && center[3] == 255);
    const bool barOk = (bar[0] == 0 && bar[1] == 0 && bar[2] == 0 && bar[3] == 255);
    return centerOk && barOk;
}

bool D3D11Renderer::testNv12RenderReadback(std::string& detailOut) {
    D3D11Renderer r;
    VideoStreamConfig cfg;
    cfg.width = 64;
    cfg.height = 64;
    cfg.fps = 60;
    cfg.codec = VideoCodec::H264;
    if (!r.initDevice(cfg, detailOut)) {
        return false;
    }

    constexpr uint32_t kW = 64;
    constexpr uint32_t kH = 64;
    constexpr size_t kYSize = kW * kH;
    constexpr size_t kUvSize = kW * (kH / 2);

    std::vector<uint8_t> slice0(kYSize + kUvSize, 0);
    std::vector<uint8_t> slice1(kYSize + kUvSize, 0);
    std::fill_n(slice1.data(), kYSize, static_cast<uint8_t>(180));
    for (size_t i = 0; i < kUvSize; i += 2) {
        slice1[kYSize + i] = 70;
        slice1[kYSize + i + 1] = 200;
    }

    D3D11_TEXTURE2D_DESC srcDesc = {};
    srcDesc.Width = kW;
    srcDesc.Height = kH;
    srcDesc.MipLevels = 1;
    srcDesc.ArraySize = 2;
    srcDesc.Format = DXGI_FORMAT_NV12;
    srcDesc.SampleDesc.Count = 1;
    srcDesc.Usage = D3D11_USAGE_DEFAULT;
    srcDesc.BindFlags = D3D11_BIND_SHADER_RESOURCE;

    D3D11_SUBRESOURCE_DATA initData[2] = {};
    initData[0].pSysMem = slice0.data();
    initData[0].SysMemPitch = kW;
    initData[1].pSysMem = slice1.data();
    initData[1].SysMemPitch = kW;

    ComPtr<ID3D11Texture2D> srcTex;
    HRESULT hr = r.device_->CreateTexture2D(&srcDesc, initData, srcTex.GetAddressOf());
    if (FAILED(hr)) {
        detailOut = formatHr("CreateTexture2D(NV12 array) failed", hr);
        r.shutdown();
        return false;
    }

    if (!r.submitDecodedGpuFrame(srcTex.Get(), 1, kW, kH, kW, kH, 0, 0, DXGI_FORMAT_NV12, 0, 0, 0)) {
        detailOut = "submitDecodedGpuFrame returned false";
        r.shutdown();
        return false;
    }

    int slotIdx = r.latestSlot_.load();
    if (slotIdx < 0 || !r.slots_[slotIdx].srvY || !r.slots_[slotIdx].srvUV) {
        detailOut = "Submitted NV12 slot missing SRVs";
        r.shutdown();
        return false;
    }

    D3D11_TEXTURE2D_DESC rtDesc = {};
    rtDesc.Width = kW;
    rtDesc.Height = kH;
    rtDesc.MipLevels = 1;
    rtDesc.ArraySize = 1;
    rtDesc.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    rtDesc.SampleDesc.Count = 1;
    rtDesc.Usage = D3D11_USAGE_DEFAULT;
    rtDesc.BindFlags = D3D11_BIND_RENDER_TARGET;

    ComPtr<ID3D11Texture2D> rtTex;
    hr = r.device_->CreateTexture2D(&rtDesc, nullptr, rtTex.GetAddressOf());
    if (FAILED(hr)) {
        detailOut = formatHr("CreateTexture2D(RT) failed", hr);
        r.shutdown();
        return false;
    }

    ComPtr<ID3D11RenderTargetView> rtView;
    hr = r.device_->CreateRenderTargetView(rtTex.Get(), nullptr, rtView.GetAddressOf());
    if (FAILED(hr)) {
        detailOut = formatHr("CreateRenderTargetView failed", hr);
        r.shutdown();
        return false;
    }

    D3D11_TEXTURE2D_DESC stageDesc = rtDesc;
    stageDesc.Usage = D3D11_USAGE_STAGING;
    stageDesc.BindFlags = 0;
    stageDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;

    ComPtr<ID3D11Texture2D> stageTex;
    hr = r.device_->CreateTexture2D(&stageDesc, nullptr, stageTex.GetAddressOf());
    if (FAILED(hr)) {
        detailOut = formatHr("CreateTexture2D(staging) failed", hr);
        r.shutdown();
        return false;
    }

    VideoConstantBuffer cb = {};
    cb.uvScale[0] = 1.0f;
    cb.uvScale[1] = 1.0f;
    cb.uvOffset[0] = 0.0f;
    cb.uvOffset[1] = 0.0f;
    cb.posScale[0] = 0.5f;
    cb.posScale[1] = 1.0f;
    cb.brightness = 1.0f;

    uint8_t center[4] = {};
    uint8_t bar[4] = {};
    bool mappedOk = false;

    {
        std::lock_guard<std::mutex> ctxLock(r.contextMutex_);
        D3D11_MAPPED_SUBRESOURCE cbMap = {};
        if (SUCCEEDED(r.context_->Map(r.videoCB_.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &cbMap))) {
            std::memcpy(cbMap.pData, &cb, sizeof(cb));
            r.context_->Unmap(r.videoCB_.Get(), 0);
        } else {
            detailOut = "Map(videoCB) failed";
            r.shutdown();
            return false;
        }

        const float black[4] = { 0.0f, 0.0f, 0.0f, 1.0f };
        ID3D11RenderTargetView* rtvPtr = rtView.Get();
        r.context_->OMSetRenderTargets(1, &rtvPtr, nullptr);
        r.context_->ClearRenderTargetView(rtvPtr, black);

        D3D11_VIEWPORT vp = { 0.0f, 0.0f, static_cast<float>(kW), static_cast<float>(kH), 0.0f, 1.0f };
        r.context_->RSSetViewports(1, &vp);
        r.context_->RSSetState(r.rasterizerState_.Get());

        r.context_->IASetInputLayout(nullptr);
        r.context_->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        r.context_->VSSetShader(r.videoVS_.Get(), nullptr, 0);
        r.context_->VSSetConstantBuffers(0, 1, r.videoCB_.GetAddressOf());
        r.context_->PSSetShader(r.nv12PS_.Get(), nullptr, 0);
        r.context_->PSSetConstantBuffers(0, 1, r.videoCB_.GetAddressOf());
        ID3D11ShaderResourceView* srvs[2] = { r.slots_[slotIdx].srvY.Get(), r.slots_[slotIdx].srvUV.Get() };
        r.context_->PSSetShaderResources(0, 2, srvs);
        r.context_->PSSetSamplers(0, 1, r.linearSampler_.GetAddressOf());
        r.context_->OMSetBlendState(nullptr, nullptr, 0xffffffff);
        r.context_->Draw(6, 0);

        ID3D11ShaderResourceView* nullSrvs[2] = { nullptr, nullptr };
        r.context_->PSSetShaderResources(0, 2, nullSrvs);
        r.context_->OMSetRenderTargets(0, nullptr, nullptr);

        r.context_->CopyResource(stageTex.Get(), rtTex.Get());

        D3D11_MAPPED_SUBRESOURCE readMap = {};
        hr = r.context_->Map(stageTex.Get(), 0, D3D11_MAP_READ, 0, &readMap);
        if (SUCCEEDED(hr) && readMap.pData) {
            const uint8_t* base = static_cast<const uint8_t*>(readMap.pData);
            const uint8_t* row32 = base + static_cast<size_t>(32) * readMap.RowPitch;
            std::memcpy(center, row32 + 32 * 4, 4);
            std::memcpy(bar, row32 + 4 * 4, 4);
            r.context_->Unmap(stageTex.Get(), 0);
            mappedOk = true;
        }
    }

    r.shutdown();

    if (!mappedOk) {
        detailOut = formatHr("Map(staging) failed", hr);
        return false;
    }

    char buf[160] = {};
    std::snprintf(
        buf, sizeof(buf),
        "center=(%u,%u,%u,%u) letterbox=(%u,%u,%u,%u)",
        center[0], center[1], center[2], center[3],
        bar[0], bar[1], bar[2], bar[3]
    );
    detailOut = buf;

    const bool centerOk = (center[0] >= 245 && center[1] >= 145 && center[1] <= 185 &&
                           center[2] >= 50 && center[2] <= 90 && center[3] == 255);
    const bool barOk = (bar[0] == 0 && bar[1] == 0 && bar[2] == 0 && bar[3] == 255);
    return centerOk && barOk;
}

bool D3D11Renderer::initDevice(const VideoStreamConfig& config, std::string& errorOut) {
    config_ = config;
    allowTearing_.store(config.allowTearing);
    hudVisible_.store(config.showHud);
    fullscreen_.store(config.fullscreen);
    videoFormat_.store(static_cast<int32_t>(config.videoFormat));
    brightness_.store(std::clamp(config.brightness, 0.25f, 2.0f));
    {
        std::lock_guard<std::mutex> lock(touchpadCfgMutex_);
        touchpadCfg_ = config.touchpad;
        touchpadCfg_.scale = std::clamp(touchpadCfg_.scale, 0.5f, 2.0f);
        touchpadCfg_.opacity = std::clamp(touchpadCfg_.opacity, 0.0f, 0.8f);
    }

    if (device_) {
        return true;
    }

    HRESULT hr = CreateDXGIFactory1(IID_PPV_ARGS(dxgiFactory_.ReleaseAndGetAddressOf()));
    if (FAILED(hr)) {
        errorOut = formatHr("CreateDXGIFactory1 failed", hr);
        return false;
    }

    BOOL allowTearing = FALSE;
    ComPtr<IDXGIFactory5> factory5;
    if (SUCCEEDED(dxgiFactory_.As(&factory5))) {
        if (SUCCEEDED(factory5->CheckFeatureSupport(DXGI_FEATURE_PRESENT_ALLOW_TEARING, &allowTearing, sizeof(allowTearing)))) {
            tearingSupported_ = (allowTearing == TRUE);
        }
    }

    ComPtr<IDXGIAdapter1> adapter;
    if (SUCCEEDED(dxgiFactory_->EnumAdapters1(0, adapter.GetAddressOf()))) {
        DXGI_ADAPTER_DESC1 desc = {};
        if (SUCCEEDED(adapter->GetDesc1(&desc))) {
            adapterName_ = wideToUtf8(desc.Description);
        }
    }

    D3D_FEATURE_LEVEL levels[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0 };
    D3D_FEATURE_LEVEL achieved = D3D_FEATURE_LEVEL_11_0;
    UINT flags = D3D11_CREATE_DEVICE_VIDEO_SUPPORT | D3D11_CREATE_DEVICE_BGRA_SUPPORT;
    hr = D3D11CreateDevice(
        nullptr,
        D3D_DRIVER_TYPE_HARDWARE,
        nullptr,
        flags,
        levels,
        static_cast<UINT>(std::size(levels)),
        D3D11_SDK_VERSION,
        device_.ReleaseAndGetAddressOf(),
        &achieved,
        context_.ReleaseAndGetAddressOf()
    );
    if (FAILED(hr)) {
        errorOut = formatHr("D3D11CreateDevice failed", hr);
        return false;
    }

    ComPtr<ID3D10Multithread> mt;
    if (SUCCEEDED(device_.As(&mt))) {
        mt->SetMultithreadProtected(TRUE);
    }

    ComPtr<IDXGIDevice1> dxgiDev;
    if (SUCCEEDED(device_.As(&dxgiDev))) {
        dxgiDev->SetMaximumFrameLatency(1);
    }

    HMONITOR monitor = MonitorFromPoint(POINT{0, 0}, MONITOR_DEFAULTTOPRIMARY);
    refreshRateHz_ = queryMonitorRefreshRate(monitor);

    if (!compileShaders(errorOut)) {
        return false;
    }
    if (!createHudResources(errorOut)) {
        return false;
    }

    return true;
}

bool D3D11Renderer::compileShaders(std::string& errorOut) {
    ComPtr<ID3DBlob> vsBlob, nv12Blob, p010Blob, p010HdrBlob, nv12HdrBlob;
    if (FAILED(compileHlsl(kVideoVS, "main", "vs_5_0", vsBlob.GetAddressOf(), errorOut))) return false;
    if (FAILED(compileHlsl(kNv12PS, "main", "ps_5_0", nv12Blob.GetAddressOf(), errorOut))) return false;
    if (FAILED(compileHlsl(kP010PS, "main", "ps_5_0", p010Blob.GetAddressOf(), errorOut))) return false;
    if (FAILED(compileHlsl(kP010HdrPS, "main", "ps_5_0", p010HdrBlob.GetAddressOf(), errorOut))) return false;
    if (FAILED(compileHlsl(kNv12HdrPS, "main", "ps_5_0", nv12HdrBlob.GetAddressOf(), errorOut))) return false;

    HRESULT hr = device_->CreateVertexShader(vsBlob->GetBufferPointer(), vsBlob->GetBufferSize(), nullptr, videoVS_.ReleaseAndGetAddressOf());
    if (FAILED(hr)) { errorOut = formatHr("CreateVertexShader(video) failed", hr); return false; }

    hr = device_->CreatePixelShader(nv12Blob->GetBufferPointer(), nv12Blob->GetBufferSize(), nullptr, nv12PS_.ReleaseAndGetAddressOf());
    if (FAILED(hr)) { errorOut = formatHr("CreatePixelShader(nv12) failed", hr); return false; }

    hr = device_->CreatePixelShader(p010Blob->GetBufferPointer(), p010Blob->GetBufferSize(), nullptr, p010PS_.ReleaseAndGetAddressOf());
    if (FAILED(hr)) { errorOut = formatHr("CreatePixelShader(p010) failed", hr); return false; }

    hr = device_->CreatePixelShader(p010HdrBlob->GetBufferPointer(), p010HdrBlob->GetBufferSize(), nullptr, p010HdrPS_.ReleaseAndGetAddressOf());
    if (FAILED(hr)) { errorOut = formatHr("CreatePixelShader(p010Hdr) failed", hr); return false; }

    hr = device_->CreatePixelShader(nv12HdrBlob->GetBufferPointer(), nv12HdrBlob->GetBufferSize(), nullptr, nv12HdrPS_.ReleaseAndGetAddressOf());
    if (FAILED(hr)) { errorOut = formatHr("CreatePixelShader(nv12Hdr) failed", hr); return false; }

    D3D11_SAMPLER_DESC sampDesc = {};
    sampDesc.Filter = D3D11_FILTER_MIN_MAG_MIP_LINEAR;
    sampDesc.AddressU = D3D11_TEXTURE_ADDRESS_CLAMP;
    sampDesc.AddressV = D3D11_TEXTURE_ADDRESS_CLAMP;
    sampDesc.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
    sampDesc.MaxLOD = D3D11_FLOAT32_MAX;
    hr = device_->CreateSamplerState(&sampDesc, linearSampler_.ReleaseAndGetAddressOf());
    if (FAILED(hr)) { errorOut = formatHr("CreateSamplerState failed", hr); return false; }

    D3D11_RASTERIZER_DESC rsDesc = {};
    rsDesc.FillMode = D3D11_FILL_SOLID;
    rsDesc.CullMode = D3D11_CULL_NONE;
    rsDesc.FrontCounterClockwise = FALSE;
    rsDesc.DepthClipEnable = FALSE;
    hr = device_->CreateRasterizerState(&rsDesc, rasterizerState_.ReleaseAndGetAddressOf());
    if (FAILED(hr)) { errorOut = formatHr("CreateRasterizerState failed", hr); return false; }

    D3D11_BUFFER_DESC cbDesc = {};
    cbDesc.ByteWidth = sizeof(VideoConstantBuffer);
    cbDesc.Usage = D3D11_USAGE_DYNAMIC;
    cbDesc.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
    cbDesc.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
    hr = device_->CreateBuffer(&cbDesc, nullptr, videoCB_.ReleaseAndGetAddressOf());
    if (FAILED(hr)) { errorOut = formatHr("CreateBuffer(videoCB) failed", hr); return false; }

    return true;
}

bool D3D11Renderer::createHudResources(std::string& errorOut) {
    ComPtr<ID3DBlob> vsBlob, psBlob, psHdrBlob;
    if (FAILED(compileHlsl(kHudVS, "main", "vs_5_0", vsBlob.GetAddressOf(), errorOut))) return false;
    if (FAILED(compileHlsl(kHudPS, "main", "ps_5_0", psBlob.GetAddressOf(), errorOut))) return false;
    if (FAILED(compileHlsl(kHudHdrPS, "main", "ps_5_0", psHdrBlob.GetAddressOf(), errorOut))) return false;

    HRESULT hr = device_->CreateVertexShader(vsBlob->GetBufferPointer(), vsBlob->GetBufferSize(), nullptr, hudVS_.ReleaseAndGetAddressOf());
    if (FAILED(hr)) { errorOut = formatHr("CreateVertexShader(hud) failed", hr); return false; }

    hr = device_->CreatePixelShader(psBlob->GetBufferPointer(), psBlob->GetBufferSize(), nullptr, hudPS_.ReleaseAndGetAddressOf());
    if (FAILED(hr)) { errorOut = formatHr("CreatePixelShader(hud) failed", hr); return false; }

    hr = device_->CreatePixelShader(psHdrBlob->GetBufferPointer(), psHdrBlob->GetBufferSize(), nullptr, hudHdrPS_.ReleaseAndGetAddressOf());
    if (FAILED(hr)) { errorOut = formatHr("CreatePixelShader(hudHdr) failed", hr); return false; }

    D3D11_INPUT_ELEMENT_DESC elems[] = {
        { "POSITION", 0, DXGI_FORMAT_R32G32_FLOAT,       0, offsetof(HudVertex, x), D3D11_INPUT_PER_VERTEX_DATA, 0 },
        { "TEXCOORD", 0, DXGI_FORMAT_R32G32_FLOAT,       0, offsetof(HudVertex, u), D3D11_INPUT_PER_VERTEX_DATA, 0 },
        { "COLOR",    0, DXGI_FORMAT_R32G32B32A32_FLOAT, 0, offsetof(HudVertex, r), D3D11_INPUT_PER_VERTEX_DATA, 0 },
    };
    hr = device_->CreateInputLayout(elems, static_cast<UINT>(std::size(elems)), vsBlob->GetBufferPointer(), vsBlob->GetBufferSize(), hudLayout_.ReleaseAndGetAddressOf());
    if (FAILED(hr)) { errorOut = formatHr("CreateInputLayout(hud) failed", hr); return false; }

    // Bake 5x7 font atlas into R8_UNORM texture
    std::vector<uint8_t> atlas(kAtlasW * kAtlasH, 0);
    for (int g = 0; g < 95; ++g) {
        int col = g % kFontAtlasCols;
        int row = g / kFontAtlasCols;
        int ox = col * kCellW;
        int oy = row * kCellH;
        for (int y = 0; y < kGlyphH; ++y) {
            uint8_t bits = kFont5x7[g][y];
            for (int x = 0; x < kGlyphW; ++x) {
                bool on = (bits & (1u << (kGlyphW - 1 - x))) != 0;
                atlas[(oy + y) * kAtlasW + (ox + x)] = on ? 255 : 0;
            }
        }
    }

    D3D11_TEXTURE2D_DESC td = {};
    td.Width = kAtlasW;
    td.Height = kAtlasH;
    td.MipLevels = 1;
    td.ArraySize = 1;
    td.Format = DXGI_FORMAT_R8_UNORM;
    td.SampleDesc.Count = 1;
    td.Usage = D3D11_USAGE_IMMUTABLE;
    td.BindFlags = D3D11_BIND_SHADER_RESOURCE;

    D3D11_SUBRESOURCE_DATA initData = {};
    initData.pSysMem = atlas.data();
    initData.SysMemPitch = kAtlasW;
    hr = device_->CreateTexture2D(&td, &initData, hudFontTex_.ReleaseAndGetAddressOf());
    if (FAILED(hr)) { errorOut = formatHr("CreateTexture2D(hudFont) failed", hr); return false; }

    hr = device_->CreateShaderResourceView(hudFontTex_.Get(), nullptr, hudFontSrv_.ReleaseAndGetAddressOf());
    if (FAILED(hr)) { errorOut = formatHr("CreateShaderResourceView(hudFont) failed", hr); return false; }

    D3D11_SAMPLER_DESC sd = {};
    sd.Filter = D3D11_FILTER_MIN_MAG_MIP_POINT;
    sd.AddressU = D3D11_TEXTURE_ADDRESS_CLAMP;
    sd.AddressV = D3D11_TEXTURE_ADDRESS_CLAMP;
    sd.AddressW = D3D11_TEXTURE_ADDRESS_CLAMP;
    hr = device_->CreateSamplerState(&sd, hudSampler_.ReleaseAndGetAddressOf());
    if (FAILED(hr)) { errorOut = formatHr("CreateSamplerState(hud) failed", hr); return false; }

    D3D11_BLEND_DESC bd = {};
    bd.RenderTarget[0].BlendEnable = TRUE;
    bd.RenderTarget[0].SrcBlend = D3D11_BLEND_SRC_ALPHA;
    bd.RenderTarget[0].DestBlend = D3D11_BLEND_INV_SRC_ALPHA;
    bd.RenderTarget[0].BlendOp = D3D11_BLEND_OP_ADD;
    bd.RenderTarget[0].SrcBlendAlpha = D3D11_BLEND_ONE;
    bd.RenderTarget[0].DestBlendAlpha = D3D11_BLEND_INV_SRC_ALPHA;
    bd.RenderTarget[0].BlendOpAlpha = D3D11_BLEND_OP_ADD;
    bd.RenderTarget[0].RenderTargetWriteMask = D3D11_COLOR_WRITE_ENABLE_ALL;
    hr = device_->CreateBlendState(&bd, hudBlend_.ReleaseAndGetAddressOf());
    if (FAILED(hr)) { errorOut = formatHr("CreateBlendState(hud) failed", hr); return false; }

    return true;
}

bool D3D11Renderer::ensureStagingSlot(int index, uint32_t width, uint32_t height, DXGI_FORMAT fmt) {
    auto& slot = slots_[index];
    if (slot.texture && slot.codedW == width && slot.codedH == height && slot.format == fmt) {
        return true;
    }

    slot.srvY.Reset();
    slot.srvUV.Reset();
    slot.texture.Reset();

    DXGI_FORMAT yFmt = (fmt == DXGI_FORMAT_P010) ? DXGI_FORMAT_R16_UNORM : DXGI_FORMAT_R8_UNORM;
    DXGI_FORMAT uvFmt = (fmt == DXGI_FORMAT_P010) ? DXGI_FORMAT_R16G16_UNORM : DXGI_FORMAT_R8G8_UNORM;

    D3D11_TEXTURE2D_DESC td = {};
    td.Width = width;
    td.Height = height;
    td.MipLevels = 1;
    td.ArraySize = 1;
    td.Format = fmt;
    td.SampleDesc.Count = 1;
    td.Usage = D3D11_USAGE_DEFAULT;
    td.BindFlags = D3D11_BIND_SHADER_RESOURCE;

    HRESULT hr = device_->CreateTexture2D(&td, nullptr, slot.texture.GetAddressOf());
    if (FAILED(hr)) {
        return false;
    }

    D3D11_SHADER_RESOURCE_VIEW_DESC srvDesc = {};
    srvDesc.Format = yFmt;
    srvDesc.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
    srvDesc.Texture2D.MipLevels = 1;
    if (FAILED(device_->CreateShaderResourceView(slot.texture.Get(), &srvDesc, slot.srvY.GetAddressOf()))) {
        return false;
    }

    srvDesc.Format = uvFmt;
    if (FAILED(device_->CreateShaderResourceView(slot.texture.Get(), &srvDesc, slot.srvUV.GetAddressOf()))) {
        return false;
    }

    slot.codedW = width;
    slot.codedH = height;
    slot.format = fmt;
    return true;
}

bool D3D11Renderer::submitDecodedGpuFrame(
    ID3D11Texture2D* srcTex,
    UINT subresourceIdx,
    uint32_t codedW,
    uint32_t codedH,
    uint32_t displayW,
    uint32_t displayH,
    uint32_t cropLeft,
    uint32_t cropTop,
    DXGI_FORMAT fmt,
    int64_t pushedAtQpc,
    int64_t decodeStartQpc,
    int64_t decodeDoneQpc
) {
    if (!device_ || !context_ || !srcTex || codedW == 0 || codedH == 0) {
        return false;
    }
    if (fmt != DXGI_FORMAT_NV12 && fmt != DXGI_FORMAT_P010) {
        return false;
    }

    int targetSlot = 0;
    {
        std::lock_guard<std::mutex> lock(slotMutex_);
        targetSlot = (lastRenderedSlot_ == 0) ? 1 : 0;
    }

    ComPtr<ID3D11Device> srcDev;
    srcTex->GetDevice(srcDev.GetAddressOf());
    const bool sameDevice = (srcDev.Get() == device_.Get());

    {
        std::lock_guard<std::mutex> ctxLock(contextMutex_);
        if (!ensureStagingSlot(targetSlot, codedW, codedH, fmt)) {
            return false;
        }

        context_->CopySubresourceRegion(
            slots_[targetSlot].texture.Get(),
            0,
            0, 0, 0,
            srcTex,
            subresourceIdx,
            nullptr
        );
        context_->Flush();
    }

    {
        std::lock_guard<std::mutex> lock(slotMutex_);
        auto& slot = slots_[targetSlot];
        slot.displayW = displayW > 0 ? displayW : codedW;
        slot.displayH = displayH > 0 ? displayH : codedH;
        slot.cropLeft = cropLeft;
        slot.cropTop = cropTop;
        slot.pushedAtQpc = pushedAtQpc;
        slot.decodeStartQpc = decodeStartQpc;
        slot.decodeDoneQpc = decodeDoneQpc;
        slot.valid = true;

        if (hasNewFrame_.load()) {
            droppedFrames_.fetch_add(1);
        }
        latestSlot_.store(targetSlot);
        lastWrittenSlot_ = targetSlot;
        lastSubmitGpu_ = true;
        lastSubmitSameDevice_ = sameDevice;
        pendingPresentedSeq_ += 1;
        hasNewFrame_.store(true);
    }

    if (pushedAtQpc > 0 && decodeStartQpc >= pushedAtQpc && decodeDoneQpc >= decodeStartQpc) {
        std::lock_guard<std::mutex> sl(statsMutex_);
        queueEma_.push(qpcDeltaMs(pushedAtQpc, decodeStartQpc));
        decodeEma_.push(qpcDeltaMs(decodeStartQpc, decodeDoneQpc));
    }

    if (frameReadyEvent_) {
        SetEvent(frameReadyEvent_);
    }
    return true;
}

bool D3D11Renderer::submitCpuNv12Frame(
    const uint8_t* yPlane,
    int yStride,
    const uint8_t* uvPlane,
    int uvStride,
    uint32_t width,
    uint32_t height,
    int64_t pushedAtQpc,
    int64_t decodeStartQpc,
    int64_t decodeDoneQpc
) {
    if (!device_ || !context_ || !yPlane || !uvPlane || width == 0 || height == 0) {
        return false;
    }

    int targetSlot = (latestSlot_.load() == 0) ? 1 : 0;

    {
        std::lock_guard<std::mutex> ctxLock(contextMutex_);
        if (!ensureStagingSlot(targetSlot, width, height, DXGI_FORMAT_NV12)) {
            return false;
        }

        // Pack into temporary contiguous NV12 buffer and upload via UpdateSubresource
        const size_t ySize = static_cast<size_t>(width) * height;
        const size_t uvH = height / 2;
        const size_t uvSize = static_cast<size_t>(width) * uvH;
        std::vector<uint8_t> packed(ySize + uvSize);
        for (uint32_t y = 0; y < height; ++y) {
            std::memcpy(packed.data() + static_cast<size_t>(y) * width, yPlane + static_cast<size_t>(y) * yStride, width);
        }
        for (uint32_t y = 0; y < uvH; ++y) {
            std::memcpy(packed.data() + ySize + static_cast<size_t>(y) * width, uvPlane + static_cast<size_t>(y) * uvStride, width);
        }
        context_->UpdateSubresource(slots_[targetSlot].texture.Get(), 0, nullptr, packed.data(), width, 0);
    }

    {
        std::lock_guard<std::mutex> lock(slotMutex_);
        auto& slot = slots_[targetSlot];
        slot.displayW = width;
        slot.displayH = height;
        slot.cropLeft = 0;
        slot.cropTop = 0;
        slot.pushedAtQpc = pushedAtQpc;
        slot.decodeStartQpc = decodeStartQpc;
        slot.decodeDoneQpc = decodeDoneQpc;
        slot.valid = true;

        if (hasNewFrame_.load()) {
            droppedFrames_.fetch_add(1);
        }
        latestSlot_.store(targetSlot);
        lastWrittenSlot_ = targetSlot;
        lastSubmitGpu_ = false;
        lastSubmitSameDevice_ = true;
        pendingPresentedSeq_ += 1;
        hasNewFrame_.store(true);
    }

    if (pushedAtQpc > 0 && decodeStartQpc >= pushedAtQpc && decodeDoneQpc >= decodeStartQpc) {
        std::lock_guard<std::mutex> sl(statsMutex_);
        queueEma_.push(qpcDeltaMs(pushedAtQpc, decodeStartQpc));
        decodeEma_.push(qpcDeltaMs(decodeStartQpc, decodeDoneQpc));
    }

    if (frameReadyEvent_) {
        SetEvent(frameReadyEvent_);
    }
    return true;
}

bool D3D11Renderer::createSwapChainForWindow(HWND hwnd, uint32_t width, uint32_t height, std::string& errorOut) {
    hdrOutputActive_.store(false);
    swapChainFormat_ = DXGI_FORMAT_R8G8B8A8_UNORM;

    HMONITOR mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
    const bool monitorHdr = queryMonitorHdrEnabled(mon, nullptr);
    const bool wantHdr10 = (config_.codec == VideoCodec::H265_HDR && monitorHdr);

    auto tryCreate = [&](DXGI_FORMAT fmt, ComPtr<IDXGISwapChain3>& outSc3, HRESULT& outHr) -> bool {
        DXGI_SWAP_CHAIN_DESC1 scDesc = {};
        scDesc.Width = std::max(1u, width);
        scDesc.Height = std::max(1u, height);
        scDesc.Format = fmt;
        scDesc.Stereo = FALSE;
        scDesc.SampleDesc.Count = 1;
        scDesc.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
        scDesc.BufferCount = 2;
        scDesc.Scaling = DXGI_SCALING_STRETCH;
        scDesc.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
        scDesc.AlphaMode = DXGI_ALPHA_MODE_IGNORE;
        scDesc.Flags = DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT |
                       (tearingSupported_ ? DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING : 0u);

        ComPtr<IDXGISwapChain1> sc1;
        outHr = dxgiFactory_->CreateSwapChainForHwnd(
            device_.Get(),
            hwnd,
            &scDesc,
            nullptr,
            nullptr,
            sc1.GetAddressOf()
        );
        if (FAILED(outHr)) {
            return false;
        }
        outHr = sc1.As(&outSc3);
        return SUCCEEDED(outHr);
    };

    HRESULT hr = E_FAIL;
    if (wantHdr10) {
        ComPtr<IDXGISwapChain3> sc3Hdr;
        if (tryCreate(DXGI_FORMAT_R10G10B10A2_UNORM, sc3Hdr, hr)) {
            UINT colorSupport = 0;
            const DXGI_COLOR_SPACE_TYPE cs = DXGI_COLOR_SPACE_RGB_FULL_G2084_NONE_P2020;
            if (SUCCEEDED(sc3Hdr->CheckColorSpaceSupport(cs, &colorSupport)) &&
                (colorSupport & DXGI_SWAP_CHAIN_COLOR_SPACE_SUPPORT_FLAG_PRESENT) != 0 &&
                SUCCEEDED(sc3Hdr->SetColorSpace1(cs))) {
                swapChain_ = sc3Hdr;
                swapChainFormat_ = DXGI_FORMAT_R10G10B10A2_UNORM;
                hdrOutputActive_.store(true);

                ComPtr<IDXGISwapChain4> sc4;
                if (SUCCEEDED(swapChain_.As(&sc4))) {
                    DXGI_HDR_METADATA_HDR10 meta = {};
                    // Standard BT.2020 primaries & D65 white point (0.00002 units)
                    meta.RedPrimary[0] = 35400;   meta.RedPrimary[1] = 14600;
                    meta.GreenPrimary[0] = 8500;  meta.GreenPrimary[1] = 39850;
                    meta.BluePrimary[0] = 6550;   meta.BluePrimary[1] = 2300;
                    meta.WhitePoint[0] = 15635;   meta.WhitePoint[1] = 16450;
                    meta.MaxMasteringLuminance = 1000;
                    meta.MinMasteringLuminance = 50; // 0.005 nit in 0.0001-nit units
                    meta.MaxContentLightLevel = 1000;
                    meta.MaxFrameAverageLightLevel = 400;
                    sc4->SetHDRMetaData(DXGI_HDR_METADATA_TYPE_HDR10, sizeof(meta), &meta);
                }
            }
        }
    }

    if (!swapChain_) {
        ComPtr<IDXGISwapChain3> sc3Sdr;
        if (!tryCreate(DXGI_FORMAT_R8G8B8A8_UNORM, sc3Sdr, hr)) {
            errorOut = formatHr("CreateSwapChainForHwnd failed", hr);
            return false;
        }
        swapChain_ = sc3Sdr;
        swapChainFormat_ = DXGI_FORMAT_R8G8B8A8_UNORM;
        hdrOutputActive_.store(false);
    }

    dxgiFactory_->MakeWindowAssociation(hwnd, DXGI_MWA_NO_ALT_ENTER);
    swapChain_->SetMaximumFrameLatency(1);
    waitableObject_ = swapChain_->GetFrameLatencyWaitableObject();

    return createBackBufferRtv();
}

bool D3D11Renderer::createBackBufferRtv() {
    rtv_.Reset();
    ComPtr<ID3D11Texture2D> backBuffer;
    HRESULT hr = swapChain_->GetBuffer(0, IID_PPV_ARGS(backBuffer.GetAddressOf()));
    if (FAILED(hr)) {
        return false;
    }
    hr = device_->CreateRenderTargetView(backBuffer.Get(), nullptr, rtv_.ReleaseAndGetAddressOf());
    return SUCCEEDED(hr);
}

void D3D11Renderer::resizeSwapChain(uint32_t width, uint32_t height) {
    if (!swapChain_ || width == 0 || height == 0) {
        return;
    }
    std::lock_guard<std::mutex> ctxLock(contextMutex_);
    context_->OMSetRenderTargets(0, nullptr, nullptr);
    rtv_.Reset();

    UINT flags = DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT |
                 (tearingSupported_ ? DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING : 0u);
    HRESULT hr = swapChain_->ResizeBuffers(2, width, height, swapChainFormat_, flags);
    if (SUCCEEDED(hr)) {
        createBackBufferRtv();
        clientWidth_.store(width);
        clientHeight_.store(height);
    }
}

void D3D11Renderer::applyWindowStyle(bool fullscreen) {
    if (!hwnd_) return;
    DWORD style = static_cast<DWORD>(GetWindowLongW(hwnd_, GWL_STYLE));
    if (fullscreen) {
        if (!fullscreen_.load()) {
            GetWindowPlacement(hwnd_, &savedPlacement_);
            hasSavedWindowedPlacement_ = true;
        }
        HMONITOR monitor = MonitorFromWindow(hwnd_, MONITOR_DEFAULTTONEAREST);
        MONITORINFO mi = { sizeof(mi) };
        GetMonitorInfoW(monitor, &mi);
        SetWindowLongW(hwnd_, GWL_STYLE, (style & ~WS_OVERLAPPEDWINDOW) | WS_POPUP);
        SetWindowPos(
            hwnd_,
            HWND_TOP,
            mi.rcMonitor.left,
            mi.rcMonitor.top,
            mi.rcMonitor.right - mi.rcMonitor.left,
            mi.rcMonitor.bottom - mi.rcMonitor.top,
            SWP_NOOWNERZORDER | SWP_FRAMECHANGED | SWP_SHOWWINDOW
        );
        refreshRateHz_ = queryMonitorRefreshRate(monitor);
    } else {
        SetWindowLongW(hwnd_, GWL_STYLE, (style & ~WS_POPUP) | WS_OVERLAPPEDWINDOW);
        if (hasSavedWindowedPlacement_) {
            SetWindowPlacement(hwnd_, &savedPlacement_);
            SetWindowPos(
                hwnd_,
                nullptr,
                0, 0, 0, 0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_FRAMECHANGED | SWP_SHOWWINDOW
            );
        } else {
            HMONITOR monitor = MonitorFromWindow(hwnd_, MONITOR_DEFAULTTONEAREST);
            MONITORINFO mi = { sizeof(mi) };
            GetMonitorInfoW(monitor, &mi);
            int w = 1280;
            int h = 720;
            int x = mi.rcWork.left + ((mi.rcWork.right - mi.rcWork.left) - w) / 2;
            int y = mi.rcWork.top + ((mi.rcWork.bottom - mi.rcWork.top) - h) / 2;
            SetWindowPos(
                hwnd_,
                nullptr,
                x, y, w, h,
                SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_FRAMECHANGED | SWP_SHOWWINDOW
            );
        }
    }
    fullscreen_.store(fullscreen);
    windowDpi_ = queryWindowDpi(hwnd_);
    updateAndNotifyBounds();
    needsRedraw_.store(true);
    if (frameReadyEvent_) SetEvent(frameReadyEvent_);
}

void D3D11Renderer::updateAndNotifyBounds() {
    if (!hwnd_) return;
    POINT pt = { 0, 0 };
    ClientToScreen(hwnd_, &pt);
    RECT rc = {};
    GetClientRect(hwnd_, &rc);
    WindowClientBounds b;
    b.x = pt.x;
    b.y = pt.y;
    b.width = static_cast<uint32_t>(std::max<LONG>(0, rc.right - rc.left));
    b.height = static_cast<uint32_t>(std::max<LONG>(0, rc.bottom - rc.top));
    b.dpi = queryWindowDpi(hwnd_);
    b.minimized = (IsIconic(hwnd_) != FALSE);
    b.visible = (IsWindowVisible(hwnd_) != FALSE);
    b.fullscreen = fullscreen_.load();
    windowDpi_ = b.dpi;
    {
        std::lock_guard<std::mutex> lock(boundsMutex_);
        cachedBounds_ = b;
    }
    if (callbacks_.onWindowBoundsChanged) {
        callbacks_.onWindowBoundsChanged(b);
    }
}

WindowClientBounds D3D11Renderer::getWindowBounds() const {
    std::lock_guard<std::mutex> lock(boundsMutex_);
    return cachedBounds_;
}

bool D3D11Renderer::attachOverlayHwnd(uintptr_t overlayHwnd) {
    HWND prev = reinterpret_cast<HWND>(overlayHwnd_.exchange(overlayHwnd));
    if (overlayHwnd == 0) {
        if (prev && IsWindow(prev)) {
            SetWindowLongPtrW(prev, GWLP_HWNDPARENT, 0);
        }
        return true;
    }
    HWND ov = reinterpret_cast<HWND>(overlayHwnd);
    if (!hwnd_ || !IsWindow(hwnd_) || !IsWindow(ov)) {
        overlayHwnd_.store(0);
        return false;
    }
    SetWindowLongPtrW(ov, GWLP_HWNDPARENT, reinterpret_cast<LONG_PTR>(hwnd_));
    return true;
}

void D3D11Renderer::setOverlayOpen(bool open) {
    overlayOpen_.store(open);
    needsRedraw_.store(true);
    if (frameReadyEvent_) SetEvent(frameReadyEvent_);
}

void D3D11Renderer::setTouchpadConfig(const TouchpadOverlayConfig& config, uint32_t previewMs) {
    {
        std::lock_guard<std::mutex> lock(touchpadCfgMutex_);
        touchpadCfg_.position = config.position;
        touchpadCfg_.scale = std::clamp(config.scale, 0.5f, 2.0f);
        touchpadCfg_.opacity = std::clamp(config.opacity, 0.0f, 0.8f);
        touchpadCfg_.enabled = config.enabled;
        if (previewMs > 0) {
            touchpadPreviewUntilQpc_ = queryQpcNow() + (queryQpcFreq() * static_cast<int64_t>(previewMs)) / 1000LL;
        }
    }
    needsRedraw_.store(true);
    if (frameReadyEvent_) SetEvent(frameReadyEvent_);
}

D3D11Renderer::FloatRect D3D11Renderer::computeTouchpadRect(uint32_t vpW, uint32_t vpH) const {
    TouchpadOverlayConfig cfg;
    {
        std::lock_guard<std::mutex> lock(touchpadCfgMutex_);
        cfg = touchpadCfg_;
    }
    const float dpiScale = std::max(1.0f, static_cast<float>(windowDpi_) / 96.0f);
    const float w = std::clamp(280.0f * dpiScale * cfg.scale, 120.0f, static_cast<float>(vpW) * 0.85f);
    const float h = std::clamp(160.0f * dpiScale * cfg.scale, 70.0f, static_cast<float>(vpH) * 0.70f);
    const float x = (static_cast<float>(vpW) - w) * 0.5f;
    const float margin = std::max(16.0f * dpiScale, static_cast<float>(vpH) * 0.08f);
    float y = (static_cast<float>(vpH) - h) * 0.5f;
    if (cfg.position == TouchpadPosition::Top) {
        y = margin;
    } else if (cfg.position == TouchpadPosition::Bottom) {
        y = static_cast<float>(vpH) - h - margin;
    }
    return { x, y, w, h };
}

D3D11Renderer::FloatRect D3D11Renderer::computeMenuPillRect(uint32_t vpW, uint32_t vpH) const {
    (void)vpH;
    const float dpiScale = std::max(1.0f, static_cast<float>(windowDpi_) / 96.0f);
    const float w = 72.0f * dpiScale;
    const float h = 30.0f * dpiScale;
    const float x = static_cast<float>(vpW) - w - 10.0f * dpiScale;
    const float y = 8.0f * dpiScale;
    return { x, y, w, h };
}

void D3D11Renderer::wakeTouchUi(double durationMs) {
    const int64_t now = queryQpcNow();
    const bool wasVisible = (now < uiVisibleUntilQpc_);
    const int64_t target = now + static_cast<int64_t>((static_cast<double>(queryQpcFreq()) * durationMs) / 1000.0);
    if (target > uiVisibleUntilQpc_) {
        uiVisibleUntilQpc_ = target;
    }
    if (!wasVisible) {
        needsRedraw_.store(true);
        if (frameReadyEvent_) SetEvent(frameReadyEvent_);
    }
}

void D3D11Renderer::renderFrame(int slotIdx, bool isNewFrame) {
    if (!swapChain_ || !rtv_ || slotIdx < 0 || slotIdx > 1) {
        return;
    }

    int64_t pushedAtQpc = 0;
    int64_t decodeDoneQpc = 0;
    uint32_t codedW = 1, codedH = 1, displayW = 1, displayH = 1, cropLeft = 0, cropTop = 0;
    DXGI_FORMAT fmt = DXGI_FORMAT_NV12;
    bool submitGpu = false;
    bool submitSameDev = true;
    ComPtr<ID3D11ShaderResourceView> srvY, srvUV;

    {
        std::lock_guard<std::mutex> lock(slotMutex_);
        const auto& slot = slots_[slotIdx];
        if (!slot.valid || !slot.srvY || !slot.srvUV) {
            return;
        }
        srvY = slot.srvY;
        srvUV = slot.srvUV;
        codedW = slot.codedW;
        codedH = slot.codedH;
        displayW = slot.displayW;
        displayH = slot.displayH;
        cropLeft = slot.cropLeft;
        cropTop = slot.cropTop;
        fmt = slot.format;
        pushedAtQpc = slot.pushedAtQpc;
        decodeDoneQpc = slot.decodeDoneQpc;
        submitGpu = lastSubmitGpu_;
        submitSameDev = lastSubmitSameDevice_;
        lastRenderedSlot_ = slotIdx;
    }

    const uint32_t vpW = std::max(1u, clientWidth_.load());
    const uint32_t vpH = std::max(1u, clientHeight_.load());

    VideoConstantBuffer cb = {};
    cb.uvOffset[0] = static_cast<float>(cropLeft) / static_cast<float>(codedW);
    cb.uvOffset[1] = static_cast<float>(cropTop) / static_cast<float>(codedH);
    cb.uvScale[0] = static_cast<float>(displayW) / static_cast<float>(codedW);
    cb.uvScale[1] = static_cast<float>(displayH) / static_cast<float>(codedH);
    cb.brightness = brightness_.load();

    const float srcAspect = static_cast<float>(displayW) / static_cast<float>(std::max(1u, displayH));
    const float dstAspect = static_cast<float>(vpW) / static_cast<float>(std::max(1u, vpH));
    const auto mode = static_cast<VideoFormatMode>(videoFormat_.load());

    cb.posScale[0] = 1.0f;
    cb.posScale[1] = 1.0f;
    if (mode == VideoFormatMode::Default) {
        if (srcAspect > dstAspect) {
            cb.posScale[1] = dstAspect / srcAspect;
        } else if (srcAspect < dstAspect) {
            cb.posScale[0] = srcAspect / dstAspect;
        }
    } else if (mode == VideoFormatMode::Zoom) {
        if (srcAspect > dstAspect) {
            const float visibleFrac = dstAspect / srcAspect;
            cb.uvOffset[0] += cb.uvScale[0] * (1.0f - visibleFrac) * 0.5f;
            cb.uvScale[0] *= visibleFrac;
        } else if (srcAspect < dstAspect) {
            const float visibleFrac = srcAspect / dstAspect;
            cb.uvOffset[1] += cb.uvScale[1] * (1.0f - visibleFrac) * 0.5f;
            cb.uvScale[1] *= visibleFrac;
        }
    }

    int64_t renderStartQpc = queryQpcNow();
    {
        std::lock_guard<std::mutex> ctxLock(contextMutex_);

        D3D11_MAPPED_SUBRESOURCE mapped = {};
        if (SUCCEEDED(context_->Map(videoCB_.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &mapped))) {
            std::memcpy(mapped.pData, &cb, sizeof(cb));
            context_->Unmap(videoCB_.Get(), 0);
        }

        const float black[4] = { 0.0f, 0.0f, 0.0f, 1.0f };
        ID3D11RenderTargetView* rtvPtr = rtv_.Get();
        context_->OMSetRenderTargets(1, &rtvPtr, nullptr);
        context_->ClearRenderTargetView(rtvPtr, black);

        D3D11_VIEWPORT vp = { 0.0f, 0.0f, static_cast<float>(vpW), static_cast<float>(vpH), 0.0f, 1.0f };
        context_->RSSetViewports(1, &vp);
        context_->RSSetState(rasterizerState_.Get());

        context_->IASetInputLayout(nullptr);
        context_->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        context_->VSSetShader(videoVS_.Get(), nullptr, 0);
        context_->VSSetConstantBuffers(0, 1, videoCB_.GetAddressOf());
        const bool hdrOut = hdrOutputActive_.load();
        ID3D11PixelShader* activeVideoPs = hdrOut
            ? (fmt == DXGI_FORMAT_P010 ? p010HdrPS_.Get() : nv12HdrPS_.Get())
            : (fmt == DXGI_FORMAT_P010 ? p010PS_.Get() : nv12PS_.Get());
        context_->PSSetShader(activeVideoPs, nullptr, 0);
        context_->PSSetConstantBuffers(0, 1, videoCB_.GetAddressOf());
        ID3D11ShaderResourceView* srvs[2] = { srvY.Get(), srvUV.Get() };
        context_->PSSetShaderResources(0, 2, srvs);
        context_->PSSetSamplers(0, 1, linearSampler_.GetAddressOf());
        context_->OMSetBlendState(nullptr, nullptr, 0xffffffff);
        context_->Draw(6, 0);

        ID3D11ShaderResourceView* nullSrvs[2] = { nullptr, nullptr };
        context_->PSSetShaderResources(0, 2, nullSrvs);

        renderTouchpadAndMenuOverlay(vpW, vpH);

        if (hudVisible_.load()) {
            renderHudOverlay(vpW, vpH);
        }
    }

    const bool useTearing = allowTearing_.load() && tearingSupported_;
    UINT syncInterval = useTearing ? 0u : 1u;
    UINT presentFlags = useTearing ? DXGI_PRESENT_ALLOW_TEARING : 0u;
    HRESULT hr = swapChain_->Present(syncInterval, presentFlags);
    if (hr == DXGI_ERROR_DEVICE_REMOVED || hr == DXGI_ERROR_DEVICE_RESET) {
        if (callbacks_.onError) {
            callbacks_.onError(formatHr("DXGI Present failed", hr));
        }
        return;
    }

    int64_t presentEndQpc = queryQpcNow();
    uint64_t totalPresented = presentedFrames_.load();
    if (isNewFrame || totalPresented == 0) {
        totalPresented = presentedFrames_.fetch_add(1) + 1;

        std::lock_guard<std::mutex> sl(statsMutex_);
        if (decodeDoneQpc > 0) {
            renderEma_.push(qpcDeltaMs(decodeDoneQpc, presentEndQpc));
        } else {
            renderEma_.push(qpcDeltaMs(renderStartQpc, presentEndQpc));
        }
        if (pushedAtQpc > 0) {
            clientTotalEma_.push(qpcDeltaMs(pushedAtQpc, presentEndQpc));
        }
        if (fpsWindowStartQpc_ == 0) {
            fpsWindowStartQpc_ = presentEndQpc;
            fpsWindowFrames_ = 0;
        }
        fpsWindowFrames_ += 1;
        double elapsedMs = qpcDeltaMs(fpsWindowStartQpc_, presentEndQpc);
        if (elapsedMs >= 500.0) {
            currentFps_ = static_cast<double>(fpsWindowFrames_) * 1000.0 / elapsedMs;
            fpsWindowStartQpc_ = presentEndQpc;
            fpsWindowFrames_ = 0;
        }
    }

    if (totalPresented == 1 && !firstFrameSent_.exchange(true)) {
        if (callbacks_.onFirstFramePresented) {
            char diag[224] = {};
            std::snprintf(
                diag, sizeof(diag),
                "path=%s sameDev=%d fmt=%u coded=%ux%u disp=%ux%u crop=%u,%u vp=%ux%u vrr=%d hdr=%d",
                submitGpu ? "gpu" : "cpu",
                submitSameDev ? 1 : 0,
                static_cast<unsigned>(fmt),
                codedW, codedH,
                displayW, displayH,
                cropLeft, cropTop,
                vpW, vpH,
                useTearing ? 1 : 0,
                hdrOutputActive_.load() ? 1 : 0
            );
            callbacks_.onFirstFramePresented(diag);
        }
    }
}

void D3D11Renderer::renderTouchpadAndMenuOverlay(uint32_t viewportW, uint32_t viewportH) {
    if (!hudVS_ || !hudPS_ || !hudLayout_ || !hudFontSrv_ || !hudSampler_ || !hudBlend_) {
        return;
    }

    const int64_t now = queryQpcNow();
    TouchpadOverlayConfig cfg;
    int64_t previewUntil = 0;
    {
        std::lock_guard<std::mutex> lock(touchpadCfgMutex_);
        cfg = touchpadCfg_;
        previewUntil = touchpadPreviewUntilQpc_;
    }

    const bool hasActiveTouch = (activeTouches_[0].psId >= 0 || activeTouches_[1].psId >= 0);
    const bool hasRipples = !touchRipples_.empty();
    const bool uiActive = (now < uiVisibleUntilQpc_);
    const bool showMenu = !overlayOpen_.load() && uiActive;
    const bool showPad = cfg.enabled && (uiActive || (now < previewUntil) || hasActiveTouch || hasRipples);

    lastUiDrawnVisible_ = showMenu || showPad;
    if (!showMenu && !showPad) {
        return;
    }

    const float dpiScale = std::max(1.0f, static_cast<float>(windowDpi_) / 96.0f);
    std::vector<HudVertex> verts;
    verts.reserve(512);

    auto toNdcX = [viewportW](float px) { return (px / static_cast<float>(viewportW)) * 2.0f - 1.0f; };
    auto toNdcY = [viewportH](float py) { return 1.0f - (py / static_cast<float>(viewportH)) * 2.0f; };

    auto pushQuad = [&](float x0, float y0, float x1, float y1, float u0, float v0, float u1, float v1, float r, float g, float b, float a) {
        float nx0 = toNdcX(x0), ny0 = toNdcY(y0);
        float nx1 = toNdcX(x1), ny1 = toNdcY(y1);
        verts.push_back({ nx0, ny0, u0, v0, r, g, b, a });
        verts.push_back({ nx1, ny0, u1, v0, r, g, b, a });
        verts.push_back({ nx0, ny1, u0, v1, r, g, b, a });
        verts.push_back({ nx0, ny1, u0, v1, r, g, b, a });
        verts.push_back({ nx1, ny0, u1, v0, r, g, b, a });
        verts.push_back({ nx1, ny1, u1, v1, r, g, b, a });
    };

    auto pushBorder = [&](const FloatRect& rect, float t, float r, float g, float b, float a) {
        pushQuad(rect.x, rect.y, rect.x + rect.w, rect.y + t, -1, -1, -1, -1, r, g, b, a);
        pushQuad(rect.x, rect.y + rect.h - t, rect.x + rect.w, rect.y + rect.h, -1, -1, -1, -1, r, g, b, a);
        pushQuad(rect.x, rect.y, rect.x + t, rect.y + rect.h, -1, -1, -1, -1, r, g, b, a);
        pushQuad(rect.x + rect.w - t, rect.y, rect.x + rect.w, rect.y + rect.h, -1, -1, -1, -1, r, g, b, a);
    };

    auto pushText = [&](const char* text, float tx, float ty, float scale, float r, float g, float b, float a) {
        float cx = tx;
        const float charW = kCellW * scale;
        for (const char* p = text; *p; ++p) {
            unsigned char ch = static_cast<unsigned char>(*p);
            if (ch < 32 || ch > 126) ch = '?';
            int idx = ch - 32;
            int col = idx % kFontAtlasCols;
            int row = idx / kFontAtlasCols;
            float u0 = static_cast<float>(col * kCellW) / static_cast<float>(kAtlasW);
            float v0 = static_cast<float>(row * kCellH) / static_cast<float>(kAtlasH);
            float u1 = static_cast<float>(col * kCellW + kGlyphW) / static_cast<float>(kAtlasW);
            float v1 = static_cast<float>(row * kCellH + kGlyphH) / static_cast<float>(kAtlasH);
            pushQuad(cx, ty, cx + kGlyphW * scale, ty + kGlyphH * scale, u0, v0, u1, v1, r, g, b, a);
            cx += charW;
        }
    };

    auto pushSegment = [&](float x0, float y0, float x1, float y1, float halfW, float r, float g, float b, float a) {
        const float dx = x1 - x0;
        const float dy = y1 - y0;
        const float len = std::hypot(dx, dy);
        if (len < 0.5f) return;
        const float nx = -dy / len * halfW;
        const float ny = dx / len * halfW;
        float ax = toNdcX(x0 + nx), ay = toNdcY(y0 + ny);
        float bx = toNdcX(x0 - nx), by = toNdcY(y0 - ny);
        float cx = toNdcX(x1 + nx), cy = toNdcY(y1 + ny);
        float dxN = toNdcX(x1 - nx), dyN = toNdcY(y1 - ny);
        verts.push_back({ ax, ay, -1, -1, r, g, b, a });
        verts.push_back({ bx, by, -1, -1, r, g, b, a });
        verts.push_back({ cx, cy, -1, -1, r, g, b, a });
        verts.push_back({ cx, cy, -1, -1, r, g, b, a });
        verts.push_back({ bx, by, -1, -1, r, g, b, a });
        verts.push_back({ dxN, dyN, -1, -1, r, g, b, a });
    };

    auto pushCircle = [&](float cx, float cy, float radius, int segs, float r, float g, float b, float a) {
        constexpr float kTwoPi = 6.28318530718f;
        const float ncx = toNdcX(cx);
        const float ncy = toNdcY(cy);
        for (int i = 0; i < segs; ++i) {
            float a0 = kTwoPi * static_cast<float>(i) / static_cast<float>(segs);
            float a1 = kTwoPi * static_cast<float>(i + 1) / static_cast<float>(segs);
            verts.push_back({ ncx, ncy, -1, -1, r, g, b, a });
            verts.push_back({ toNdcX(cx + std::cos(a0) * radius), toNdcY(cy + std::sin(a0) * radius), -1, -1, r, g, b, a });
            verts.push_back({ toNdcX(cx + std::cos(a1) * radius), toNdcY(cy + std::sin(a1) * radius), -1, -1, r, g, b, a });
        }
    };

    if (showPad) {
        const FloatRect pad = computeTouchpadRect(viewportW, viewportH);
        const float op = std::clamp(cfg.opacity, 0.0f, 0.8f);
        if (op > 0.01f) {
            pushQuad(pad.x, pad.y, pad.x + pad.w, pad.y + pad.h, -1, -1, -1, -1, 0.067f, 0.094f, 0.153f, 0.55f * op);
            pushBorder(pad, std::max(1.0f, dpiScale), 1.0f, 1.0f, 1.0f, 0.30f * op);

            const float step = std::max(16.0f * dpiScale, 18.0f * dpiScale * std::min(cfg.scale, 1.4f));
            const float dotSz = std::max(1.5f, 1.5f * dpiScale);
            for (float gx = pad.x + step * 0.5f; gx < pad.x + pad.w - 4.0f; gx += step) {
                for (float gy = pad.y + step * 0.5f; gy < pad.y + pad.h - 4.0f; gy += step) {
                    pushQuad(gx, gy, gx + dotSz, gy + dotSz, -1, -1, -1, -1, 1.0f, 1.0f, 1.0f, 0.24f * op);
                }
            }

            const float lblScale = std::max(1.0f, 1.25f * dpiScale);
            const char* lbl = "TOUCHPAD";
            const float lblW = static_cast<float>(std::strlen(lbl)) * kCellW * lblScale;
            const float lblH = kGlyphH * lblScale;
            pushText(lbl, pad.x + pad.w - lblW - 8.0f * dpiScale, pad.y + pad.h - lblH - 6.0f * dpiScale, lblScale, 1.0f, 1.0f, 1.0f, 0.45f * op);
        }

        // Active touch trails and finger dots
        const float slotColors[2][3] = {
            { 0.973f, 0.443f, 0.443f }, // #f87171
            { 0.376f, 0.647f, 0.980f }, // #60a5fa
        };
        for (int i = 0; i < 2; ++i) {
            const auto& tp = activeTouches_[i];
            if (tp.psId < 0) continue;
            const float r = slotColors[i][0], g = slotColors[i][1], b = slotColors[i][2];
            for (size_t j = 1; j < tp.trail.size(); ++j) {
                pushSegment(tp.trail[j - 1].first, tp.trail[j - 1].second, tp.trail[j].first, tp.trail[j].second, 2.0f * dpiScale, r, g, b, 0.85f);
            }
            pushCircle(tp.clientX, tp.clientY, 8.0f * dpiScale, 12, r, g, b, 0.92f);
        }

        // Tap ripples (240ms lifetime)
        constexpr double kRippleLifeMs = 240.0;
        std::vector<TouchRipple> alive;
        alive.reserve(touchRipples_.size());
        for (const auto& rip : touchRipples_) {
            double ageMs = qpcDeltaMs(rip.startQpc, now);
            if (ageMs <= kRippleLifeMs) {
                float p = static_cast<float>(std::clamp(ageMs / kRippleLifeMs, 0.0, 1.0));
                float radius = (8.0f + p * 26.0f) * dpiScale;
                float alpha = 0.55f * (1.0f - p);
                constexpr int kRingSegs = 20;
                constexpr float kTwoPi = 6.28318530718f;
                for (int s = 0; s < kRingSegs; ++s) {
                    float a0 = kTwoPi * static_cast<float>(s) / static_cast<float>(kRingSegs);
                    float a1 = kTwoPi * static_cast<float>(s + 1) / static_cast<float>(kRingSegs);
                    pushSegment(
                        rip.x + std::cos(a0) * radius, rip.y + std::sin(a0) * radius,
                        rip.x + std::cos(a1) * radius, rip.y + std::sin(a1) * radius,
                        1.25f * dpiScale, 0.973f, 0.443f, 0.443f, alpha
                    );
                }
                alive.push_back(rip);
            }
        }
        touchRipples_ = std::move(alive);
    }

    if (showMenu) {
        const FloatRect pill = computeMenuPillRect(viewportW, viewportH);
        pushQuad(pill.x, pill.y, pill.x + pill.w, pill.y + pill.h, -1, -1, -1, -1, 0.07f, 0.09f, 0.13f, 0.78f);
        pushBorder(pill, std::max(1.0f, dpiScale), 1.0f, 1.0f, 1.0f, 0.42f);
        const float textScale = std::max(1.0f, 1.5f * dpiScale);
        const char* txt = "MENU";
        const float tw = static_cast<float>(std::strlen(txt)) * kCellW * textScale;
        const float th = kGlyphH * textScale;
        pushText(txt, pill.x + (pill.w - tw) * 0.5f, pill.y + (pill.h - th) * 0.5f, textScale, 1.0f, 1.0f, 1.0f, 0.95f);
    }

    if (verts.empty()) {
        return;
    }

    const size_t neededBytes = verts.size() * sizeof(HudVertex);
    if (!hudVB_ || neededBytes > hudVBCapacity_) {
        hudVBCapacity_ = std::max(neededBytes, size_t(32 * 1024));
        D3D11_BUFFER_DESC desc = {};
        desc.ByteWidth = static_cast<UINT>(hudVBCapacity_);
        desc.Usage = D3D11_USAGE_DYNAMIC;
        desc.BindFlags = D3D11_BIND_VERTEX_BUFFER;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
        if (FAILED(device_->CreateBuffer(&desc, nullptr, hudVB_.ReleaseAndGetAddressOf()))) {
            return;
        }
    }

    D3D11_MAPPED_SUBRESOURCE mapped = {};
    if (SUCCEEDED(context_->Map(hudVB_.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &mapped))) {
        std::memcpy(mapped.pData, verts.data(), neededBytes);
        context_->Unmap(hudVB_.Get(), 0);
    }

    UINT stride = sizeof(HudVertex);
    UINT offset = 0;
    context_->IASetInputLayout(hudLayout_.Get());
    context_->IASetVertexBuffers(0, 1, hudVB_.GetAddressOf(), &stride, &offset);
    context_->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    context_->VSSetShader(hudVS_.Get(), nullptr, 0);
    context_->PSSetShader((hdrOutputActive_.load() && hudHdrPS_) ? hudHdrPS_.Get() : hudPS_.Get(), nullptr, 0);
    context_->PSSetShaderResources(0, 1, hudFontSrv_.GetAddressOf());
    context_->PSSetSamplers(0, 1, hudSampler_.GetAddressOf());
    float blendFactor[4] = { 0, 0, 0, 0 };
    context_->OMSetBlendState(hudBlend_.Get(), blendFactor, 0xffffffff);
    context_->Draw(static_cast<UINT>(verts.size()), 0);
    context_->OMSetBlendState(nullptr, nullptr, 0xffffffff);
    ID3D11ShaderResourceView* nullSrv = nullptr;
    context_->PSSetShaderResources(0, 1, &nullSrv);
}

void D3D11Renderer::renderHudOverlay(uint32_t viewportW, uint32_t viewportH) {
    if (!hudVS_ || !hudPS_ || !hudLayout_ || !hudFontSrv_ || !hudSampler_ || !hudBlend_) {
        return;
    }

    NativeStatsSnapshot st;
    if (callbacks_.getHudStats) {
        st = callbacks_.getHudStats();
    }

    char line1[256] = {};
    char line2[256] = {};
    std::snprintf(
        line1, sizeof(line1),
        "D3D11 %s %s%s %ux%u %.1ffps %s(%uHz)%s",
        st.hwDecodeActive ? "HW" : "SW",
        st.codecName.empty() ? "--" : st.codecName.c_str(),
        st.hdrOutputActive ? " HDR10" : "",
        st.width, st.height,
        st.fps,
        st.tearingActive ? "VRR" : "VSYNC",
        st.refreshRateHz,
        st.muted ? " [MUTE]" : ""
    );
    std::snprintf(
        line2, sizeof(line2),
        "RTT %.1fms | DEC %.1fms | REN %.1fms | CLI %.1fms | AUD %.0fms | PL %.1f%% | %.1fM",
        st.rttMs,
        st.decodeAvgMs,
        st.renderAvgMs,
        st.clientTotalAvgMs,
        st.audioBufferedMs,
        st.packetLossRatio * 100.0,
        st.bitrateMbps
    );

    const float scale = (viewportH >= 1000) ? 2.0f : 1.5f;
    const float charW = kCellW * scale;
    const float charH = kCellH * scale;
    const float padX = 8.0f * scale;
    const float padY = 5.0f * scale;
    const float startX = 12.0f;
    const float startY = 12.0f;

    const size_t len1 = std::strlen(line1);
    const size_t len2 = std::strlen(line2);
    const size_t maxLen = std::max(len1, len2);
    const float boxW = maxLen * charW + padX * 2.0f;
    const float boxH = (charH * 2.0f + 3.0f * scale) + padY * 2.0f;

    std::vector<HudVertex> verts;
    verts.reserve((1 + len1 + len2) * 6);

    auto toNdcX = [viewportW](float px) { return (px / static_cast<float>(viewportW)) * 2.0f - 1.0f; };
    auto toNdcY = [viewportH](float py) { return 1.0f - (py / static_cast<float>(viewportH)) * 2.0f; };

    auto pushQuad = [&](float x0, float y0, float x1, float y1, float u0, float v0, float u1, float v1, float r, float g, float b, float a) {
        float nx0 = toNdcX(x0), ny0 = toNdcY(y0);
        float nx1 = toNdcX(x1), ny1 = toNdcY(y1);
        verts.push_back({ nx0, ny0, u0, v0, r, g, b, a });
        verts.push_back({ nx1, ny0, u1, v0, r, g, b, a });
        verts.push_back({ nx0, ny1, u0, v1, r, g, b, a });
        verts.push_back({ nx0, ny1, u0, v1, r, g, b, a });
        verts.push_back({ nx1, ny0, u1, v0, r, g, b, a });
        verts.push_back({ nx1, ny1, u1, v1, r, g, b, a });
    };

    // Translucent dark background pill
    pushQuad(startX, startY, startX + boxW, startY + boxH, -1.0f, -1.0f, -1.0f, -1.0f, 0.03f, 0.04f, 0.06f, 0.72f);

    auto pushText = [&](const char* text, float tx, float ty, float r, float g, float b) {
        float cx = tx;
        for (const char* p = text; *p; ++p) {
            unsigned char ch = static_cast<unsigned char>(*p);
            if (ch < 32 || ch > 126) ch = '?';
            int idx = ch - 32;
            int col = idx % kFontAtlasCols;
            int row = idx / kFontAtlasCols;
            float u0 = static_cast<float>(col * kCellW) / static_cast<float>(kAtlasW);
            float v0 = static_cast<float>(row * kCellH) / static_cast<float>(kAtlasH);
            float u1 = static_cast<float>(col * kCellW + kGlyphW) / static_cast<float>(kAtlasW);
            float v1 = static_cast<float>(row * kCellH + kGlyphH) / static_cast<float>(kAtlasH);
            pushQuad(cx, ty, cx + kGlyphW * scale, ty + kGlyphH * scale, u0, v0, u1, v1, r, g, b, 1.0f);
            cx += charW;
        }
    };

    pushText(line1, startX + padX, startY + padY, 0.35f, 0.95f, 0.55f);
    pushText(line2, startX + padX, startY + padY + charH + 3.0f * scale, 0.95f, 0.97f, 1.0f);

    const size_t neededBytes = verts.size() * sizeof(HudVertex);
    if (!hudVB_ || neededBytes > hudVBCapacity_) {
        hudVBCapacity_ = std::max(neededBytes, size_t(16 * 1024));
        D3D11_BUFFER_DESC desc = {};
        desc.ByteWidth = static_cast<UINT>(hudVBCapacity_);
        desc.Usage = D3D11_USAGE_DYNAMIC;
        desc.BindFlags = D3D11_BIND_VERTEX_BUFFER;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
        if (FAILED(device_->CreateBuffer(&desc, nullptr, hudVB_.ReleaseAndGetAddressOf()))) {
            return;
        }
    }

    D3D11_MAPPED_SUBRESOURCE mapped = {};
    if (SUCCEEDED(context_->Map(hudVB_.Get(), 0, D3D11_MAP_WRITE_DISCARD, 0, &mapped))) {
        std::memcpy(mapped.pData, verts.data(), neededBytes);
        context_->Unmap(hudVB_.Get(), 0);
    }

    UINT stride = sizeof(HudVertex);
    UINT offset = 0;
    context_->IASetInputLayout(hudLayout_.Get());
    context_->IASetVertexBuffers(0, 1, hudVB_.GetAddressOf(), &stride, &offset);
    context_->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    context_->VSSetShader(hudVS_.Get(), nullptr, 0);
    context_->PSSetShader((hdrOutputActive_.load() && hudHdrPS_) ? hudHdrPS_.Get() : hudPS_.Get(), nullptr, 0);
    context_->PSSetShaderResources(0, 1, hudFontSrv_.GetAddressOf());
    context_->PSSetSamplers(0, 1, hudSampler_.GetAddressOf());
    float blendFactor[4] = { 0, 0, 0, 0 };
    context_->OMSetBlendState(hudBlend_.Get(), blendFactor, 0xffffffff);
    context_->Draw(static_cast<UINT>(verts.size()), 0);
    context_->OMSetBlendState(nullptr, nullptr, 0xffffffff);
    ID3D11ShaderResourceView* nullSrv = nullptr;
    context_->PSSetShaderResources(0, 1, &nullSrv);
}

bool D3D11Renderer::start(const VideoStreamConfig& config, D3D11RendererCallbacks callbacks, std::string& errorOut) {
    if (running_.load()) {
        return true;
    }

    callbacks_ = std::move(callbacks);
    if (!initDevice(config, errorOut)) {
        return false;
    }

    stopRequested_.store(false);
    firstFrameSent_.store(false);
    initOk_.store(false);
    initError_.clear();
    ResetEvent(initDoneEvent_);

    presentThread_ = std::thread(&D3D11Renderer::presentThreadMain, this);
    WaitForSingleObject(initDoneEvent_, 5000);
    if (!initOk_.load()) {
        stopRequested_.store(true);
        if (frameReadyEvent_) SetEvent(frameReadyEvent_);
        if (presentThread_.joinable()) presentThread_.join();
        errorOut = initError_.empty() ? "Native D3D11 window thread failed to initialize." : initError_;
        return false;
    }

    running_.store(true);
    return true;
}

void D3D11Renderer::stop() {
    if (!running_.load() && !presentThread_.joinable()) {
        return;
    }
    stopRequested_.store(true);
    if (frameReadyEvent_) {
        SetEvent(frameReadyEvent_);
    }
    if (hwnd_) {
        PostMessageW(hwnd_, WM_NULL, 0, 0);
    }
    if (presentThread_.joinable()) {
        presentThread_.join();
    }
    running_.store(false);
}

void D3D11Renderer::shutdown() {
    stop();
    std::lock_guard<std::mutex> ctxLock(contextMutex_);
    for (auto& slot : slots_) {
        slot.srvY.Reset();
        slot.srvUV.Reset();
        slot.texture.Reset();
        slot.valid = false;
    }
    hudVB_.Reset();
    hudBlend_.Reset();
    hudSampler_.Reset();
    hudFontSrv_.Reset();
    hudFontTex_.Reset();
    hudLayout_.Reset();
    hudHdrPS_.Reset();
    hudPS_.Reset();
    hudVS_.Reset();
    videoCB_.Reset();
    rasterizerState_.Reset();
    linearSampler_.Reset();
    nv12HdrPS_.Reset();
    p010HdrPS_.Reset();
    p010PS_.Reset();
    nv12PS_.Reset();
    videoVS_.Reset();
    rtv_.Reset();
    if (waitableObject_) {
        CloseHandle(waitableObject_);
        waitableObject_ = nullptr;
    }
    swapChain_.Reset();
    context_.Reset();
    device_.Reset();
    dxgiFactory_.Reset();
}

void D3D11Renderer::presentThreadMain() {
    DWORD mmcssIdx = 0;
    HANDLE mmcssHandle = AvSetMmThreadCharacteristicsW(L"Games", &mmcssIdx);
    SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);

    HINSTANCE hInstance = GetModuleHandleW(nullptr);
    WNDCLASSEXW wc = {};
    wc.cbSize = sizeof(wc);
    wc.style = CS_HREDRAW | CS_VREDRAW;
    wc.lpfnWndProc = &D3D11Renderer::windowProcStatic;
    wc.hInstance = hInstance;
    HICON appIcon = loadHostExeIcon();
    wc.hIcon = appIcon;
    wc.hIconSm = appIcon;
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.hbrBackground = static_cast<HBRUSH>(GetStockObject(BLACK_BRUSH));
    wc.lpszClassName = kWindowClassName;
    RegisterClassExW(&wc);

    HMONITOR monitor = MonitorFromPoint(POINT{0, 0}, MONITOR_DEFAULTTOPRIMARY);
    MONITORINFO mi = { sizeof(mi) };
    GetMonitorInfoW(monitor, &mi);

    const int defW = 1280;
    const int defH = 720;
    const int defX = mi.rcWork.left + ((mi.rcWork.right - mi.rcWork.left) - defW) / 2;
    const int defY = mi.rcWork.top + ((mi.rcWork.bottom - mi.rcWork.top) - defH) / 2;
    savedPlacement_.length = sizeof(WINDOWPLACEMENT);
    savedPlacement_.showCmd = SW_SHOWNORMAL;
    savedPlacement_.rcNormalPosition = { defX, defY, defX + defW, defY + defH };
    hasSavedWindowedPlacement_ = true;

    const bool startFullscreen = fullscreen_.load();
    int winX = startFullscreen ? mi.rcMonitor.left : defX;
    int winY = startFullscreen ? mi.rcMonitor.top : defY;
    int winW = startFullscreen ? (mi.rcMonitor.right - mi.rcMonitor.left) : defW;
    int winH = startFullscreen ? (mi.rcMonitor.bottom - mi.rcMonitor.top) : defH;
    DWORD style = startFullscreen ? WS_POPUP : WS_OVERLAPPEDWINDOW;

    std::wstring titleW = L"PeaSyo Native D3D11";
    if (!config_.title.empty()) {
        int needed = MultiByteToWideChar(CP_UTF8, 0, config_.title.c_str(), -1, nullptr, 0);
        if (needed > 1) {
            titleW.resize(needed - 1);
            MultiByteToWideChar(CP_UTF8, 0, config_.title.c_str(), -1, titleW.data(), needed);
        }
    }

    hwnd_ = CreateWindowExW(
        0,
        kWindowClassName,
        titleW.c_str(),
        style,
        winX, winY, winW, winH,
        nullptr, nullptr, hInstance, this
    );

    if (!hwnd_) {
        initError_ = "CreateWindowExW failed for native D3D11 window.";
        SetEvent(initDoneEvent_);
        if (mmcssHandle) AvRevertMmThreadCharacteristics(mmcssHandle);
        return;
    }

    BOOL dark = TRUE;
    DwmSetWindowAttribute(hwnd_, 20 /* DWMWA_USE_IMMERSIVE_DARK_MODE */, &dark, sizeof(dark));
    RegisterTouchWindow(hwnd_, TWF_FINETOUCH | TWF_WANTPALM);

    RECT rc = {};
    GetClientRect(hwnd_, &rc);
    uint32_t initW = static_cast<uint32_t>(std::max<LONG>(1, rc.right - rc.left));
    uint32_t initH = static_cast<uint32_t>(std::max<LONG>(1, rc.bottom - rc.top));
    clientWidth_.store(initW);
    clientHeight_.store(initH);

    if (!createSwapChainForWindow(hwnd_, initW, initH, initError_)) {
        DestroyWindow(hwnd_);
        hwnd_ = nullptr;
        SetEvent(initDoneEvent_);
        if (mmcssHandle) AvRevertMmThreadCharacteristics(mmcssHandle);
        return;
    }

    ShowWindow(hwnd_, SW_SHOW);
    UpdateWindow(hwnd_);
    SetForegroundWindow(hwnd_);
    SetFocus(hwnd_);
    windowDpi_ = queryWindowDpi(hwnd_);
    updateAndNotifyBounds();

    // Present initial black frame immediately
    {
        std::lock_guard<std::mutex> ctxLock(contextMutex_);
        if (rtv_) {
            const float black[4] = { 0.0f, 0.0f, 0.0f, 1.0f };
            context_->ClearRenderTargetView(rtv_.Get(), black);
        }
    }
    swapChain_->Present(0, (allowTearing_.load() && tearingSupported_) ? DXGI_PRESENT_ALLOW_TEARING : 0u);

    initOk_.store(true);
    SetEvent(initDoneEvent_);

    while (!stopRequested_.load()) {
        MSG msg;
        while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
            if (msg.message == WM_QUIT) {
                stopRequested_.store(true);
                break;
            }
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if (stopRequested_.load()) break;

        if (pendingFullscreenToggle_.exchange(false)) {
            applyWindowStyle(pendingFullscreenValue_.load());
        }
        if (pendingVisibilityChange_.exchange(false)) {
            ShowWindow(hwnd_, pendingVisibilityValue_.load() ? SW_SHOW : SW_HIDE);
            if (pendingVisibilityValue_.load()) {
                SetForegroundWindow(hwnd_);
                SetFocus(hwnd_);
            }
        }
        if (pendingFocus_.exchange(false)) {
            if (IsIconic(hwnd_)) {
                ShowWindow(hwnd_, SW_RESTORE);
            } else {
                ShowWindow(hwnd_, SW_SHOW);
            }
            SetForegroundWindow(hwnd_);
            SetFocus(hwnd_);
        }

        uint32_t rw = pendingResizeW_.exchange(0);
        uint32_t rh = pendingResizeH_.exchange(0);
        if (rw > 0 && rh > 0) {
            resizeSwapChain(rw, rh);
            needsRedraw_.store(true);
        }

        const int64_t loopNow = queryQpcNow();
        if (touchButtonDown_ && touchButtonReleaseAtQpc_ > 0 && loopNow >= touchButtonReleaseAtQpc_) {
            touchButtonDown_ = false;
            touchButtonReleaseAtQpc_ = 0;
            emitTouchState();
        }

        int64_t previewUntil = 0;
        {
            std::lock_guard<std::mutex> lock(touchpadCfgMutex_);
            previewUntil = touchpadPreviewUntilQpc_;
        }
        const bool hasActiveTouch = (activeTouches_[0].psId >= 0 || activeTouches_[1].psId >= 0);
        const bool hasRipples = !touchRipples_.empty();
        const bool uiShouldBeVisible =
            (!overlayOpen_.load() && loopNow < uiVisibleUntilQpc_) ||
            (loopNow < uiVisibleUntilQpc_) ||
            (loopNow < previewUntil) ||
            hasActiveTouch ||
            hasRipples;
        if (hasRipples || (lastUiDrawnVisible_ && !uiShouldBeVisible)) {
            needsRedraw_.store(true);
        }

        bool isNew = hasNewFrame_.exchange(false);
        bool redraw = needsRedraw_.exchange(false);
        if (isNew || redraw) {
            if (waitableObject_) {
                WaitForSingleObjectEx(waitableObject_, 16, TRUE);
            }
            int slot = latestSlot_.load();
            if (slot >= 0) {
                renderFrame(slot, isNew);
            }
            continue;
        }

        const DWORD waitMs = (hasRipples || touchButtonReleaseAtQpc_ > 0) ? 16u : 8u;
        MsgWaitForMultipleObjectsEx(1, &frameReadyEvent_, waitMs, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
    }

    if (waitableObject_) {
        CloseHandle(waitableObject_);
        waitableObject_ = nullptr;
    }
    rtv_.Reset();
    swapChain_.Reset();
    HWND ov = reinterpret_cast<HWND>(overlayHwnd_.exchange(0));
    if (ov && IsWindow(ov)) {
        SetWindowLongPtrW(ov, GWLP_HWNDPARENT, 0);
    }
    if (hwnd_) {
        DestroyWindow(hwnd_);
        hwnd_ = nullptr;
    }
    if (mmcssHandle) {
        AvRevertMmThreadCharacteristics(mmcssHandle);
    }
}

LRESULT CALLBACK D3D11Renderer::windowProcStatic(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    D3D11Renderer* self = nullptr;
    if (msg == WM_NCCREATE) {
        auto* cs = reinterpret_cast<CREATESTRUCTW*>(lParam);
        self = static_cast<D3D11Renderer*>(cs->lpCreateParams);
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(self));
    } else {
        self = reinterpret_cast<D3D11Renderer*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
    }
    if (self) {
        return self->handleWindowMessage(hwnd, msg, wParam, lParam);
    }
    return DefWindowProcW(hwnd, msg, wParam, lParam);
}

LRESULT D3D11Renderer::handleWindowMessage(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
    switch (msg) {
        case WM_CLOSE:
            if (callbacks_.onExitRequested) {
                callbacks_.onExitRequested();
            }
            return 0;

        case WM_MOVE:
            updateAndNotifyBounds();
            return 0;

        case WM_SIZE:
            if (wParam != SIZE_MINIMIZED) {
                uint32_t w = LOWORD(lParam);
                uint32_t h = HIWORD(lParam);
                if (w > 0 && h > 0) {
                    pendingResizeW_.store(w);
                    pendingResizeH_.store(h);
                }
            }
            updateAndNotifyBounds();
            return 0;

        case WM_DPICHANGED: {
            windowDpi_ = static_cast<uint32_t>(std::max<WORD>(72, HIWORD(wParam)));
            updateAndNotifyBounds();
            needsRedraw_.store(true);
            if (frameReadyEvent_) SetEvent(frameReadyEvent_);
            return 0;
        }

        case WM_ERASEBKGND:
            return 1;

        case WM_PAINT: {
            PAINTSTRUCT ps;
            BeginPaint(hwnd, &ps);
            EndPaint(hwnd, &ps);
            needsRedraw_.store(true);
            if (frameReadyEvent_) SetEvent(frameReadyEvent_);
            return 0;
        }

        case WM_KEYDOWN:
        case WM_SYSKEYDOWN: {
            if ((lParam & (1 << 30)) != 0) return 0; // ignore auto-repeat
            if (wParam == VK_ESCAPE || wParam == VK_F1) {
                if (callbacks_.onMenuRequested) {
                    callbacks_.onMenuRequested();
                } else if (wParam == VK_ESCAPE && callbacks_.onExitRequested) {
                    callbacks_.onExitRequested();
                }
                return 0;
            }
            if (wParam == VK_F3) {
                bool next = !hudVisible_.load();
                hudVisible_.store(next);
                needsRedraw_.store(true);
                if (callbacks_.onHudToggled) callbacks_.onHudToggled(next);
                if (frameReadyEvent_) SetEvent(frameReadyEvent_);
                return 0;
            }
            if (wParam == VK_F11 || (msg == WM_SYSKEYDOWN && wParam == VK_RETURN)) {
                bool next = !fullscreen_.load();
                applyWindowStyle(next);
                if (callbacks_.onFullscreenToggled) callbacks_.onFullscreenToggled(next);
                return 0;
            }
            if (wParam == 'M') {
                if (callbacks_.onMuteToggleRequested) callbacks_.onMuteToggleRequested();
                return 0;
            }
            break;
        }

        case WM_TOUCH: {
            UINT count = LOWORD(wParam);
            if (count > 0) {
                const uint32_t vpW = std::max(1u, clientWidth_.load());
                const uint32_t vpH = std::max(1u, clientHeight_.load());
                const FloatRect menuRect = computeMenuPillRect(vpW, vpH);
                const FloatRect padRect = computeTouchpadRect(vpW, vpH);
                std::vector<TOUCHINPUT> inputs(count);
                if (GetTouchInputInfo(reinterpret_cast<HTOUCHINPUT>(lParam), count, inputs.data(), sizeof(TOUCHINPUT))) {
                    for (const auto& ti : inputs) {
                        POINT pt = { ti.x / 100, ti.y / 100 };
                        ScreenToClient(hwnd, &pt);
                        const float fx = static_cast<float>(pt.x);
                        const float fy = static_cast<float>(pt.y);
                        if (ti.dwFlags & TOUCHEVENTF_DOWN) {
                            wakeTouchUi(3500.0);
                            if (!overlayOpen_.load() && menuRect.contains(fx, fy)) {
                                if (callbacks_.onMenuRequested) callbacks_.onMenuRequested();
                                continue;
                            }
                            if (padRect.contains(fx, fy)) {
                                handlePointerDown(ti.dwID, fx, fy, padRect);
                            }
                        } else if (ti.dwFlags & TOUCHEVENTF_MOVE) {
                            bool tracked = (activeTouches_[0].psId >= 0 && activeTouches_[0].winId == ti.dwID) ||
                                           (activeTouches_[1].psId >= 0 && activeTouches_[1].winId == ti.dwID);
                            if (tracked) {
                                handlePointerMove(ti.dwID, fx, fy, padRect);
                            } else {
                                wakeTouchUi(3500.0);
                            }
                        } else if (ti.dwFlags & TOUCHEVENTF_UP) {
                            handlePointerUp(ti.dwID, fx, fy);
                        }
                    }
                    CloseTouchInputHandle(reinterpret_cast<HTOUCHINPUT>(lParam));
                    return 0;
                }
            }
            break;
        }

        case WM_LBUTTONDOWN: {
            const float fx = static_cast<float>(GET_X_LPARAM(lParam));
            const float fy = static_cast<float>(GET_Y_LPARAM(lParam));
            const uint32_t vpW = std::max(1u, clientWidth_.load());
            const uint32_t vpH = std::max(1u, clientHeight_.load());
            const FloatRect menuRect = computeMenuPillRect(vpW, vpH);
            const FloatRect padRect = computeTouchpadRect(vpW, vpH);
            wakeTouchUi(3500.0);
            if (!overlayOpen_.load() && menuRect.contains(fx, fy)) {
                if (callbacks_.onMenuRequested) callbacks_.onMenuRequested();
                return 0;
            }
            if (padRect.contains(fx, fy)) {
                mouseDown_ = true;
                mouseDownQpc_ = queryQpcNow();
                SetCapture(hwnd);
                handlePointerDown(0xFFFFFFFFu, fx, fy, padRect);
            }
            return 0;
        }

        case WM_MOUSEMOVE: {
            const float fx = static_cast<float>(GET_X_LPARAM(lParam));
            const float fy = static_cast<float>(GET_Y_LPARAM(lParam));
            if (mouseDown_) {
                const uint32_t vpW = std::max(1u, clientWidth_.load());
                const uint32_t vpH = std::max(1u, clientHeight_.load());
                handlePointerMove(0xFFFFFFFFu, fx, fy, computeTouchpadRect(vpW, vpH));
            } else {
                wakeTouchUi(3500.0);
            }
            return 0;
        }

        case WM_LBUTTONUP:
            if (mouseDown_) {
                mouseDown_ = false;
                ReleaseCapture();
                const float fx = static_cast<float>(GET_X_LPARAM(lParam));
                const float fy = static_cast<float>(GET_Y_LPARAM(lParam));
                handlePointerUp(0xFFFFFFFFu, fx, fy);
            }
            return 0;
    }
    return DefWindowProcW(hwnd, msg, wParam, lParam);
}

uint16_t D3D11Renderer::mapClientXToTouchpad(float x, const FloatRect& pad) const {
    float norm = (pad.w > 1.0f) ? std::clamp((x - pad.x) / pad.w, 0.0f, 1.0f) : 0.0f;
    return static_cast<uint16_t>(std::lround(norm * 1919.0f));
}

uint16_t D3D11Renderer::mapClientYToTouchpad(float y, const FloatRect& pad) const {
    float norm = (pad.h > 1.0f) ? std::clamp((y - pad.y) / pad.h, 0.0f, 1.0f) : 0.0f;
    float maxY = isPs5_ ? 1079.0f : 941.0f;
    return static_cast<uint16_t>(std::lround(norm * maxY));
}

void D3D11Renderer::handlePointerDown(DWORD id, float x, float y, const FloatRect& pad) {
    int slot = -1;
    for (int i = 0; i < 2; ++i) {
        if (activeTouches_[i].psId < 0) {
            slot = i;
            break;
        }
    }
    if (slot < 0) return;

    auto& tp = activeTouches_[slot];
    tp.winId = id;
    tp.psId = touchIdNext_;
    touchIdNext_ = static_cast<uint8_t>((touchIdNext_ + 1) & 0x7F);
    tp.clientX = x;
    tp.clientY = y;
    tp.startClientX = x;
    tp.startClientY = y;
    tp.downQpc = queryQpcNow();
    tp.trail.clear();
    tp.trail.emplace_back(x, y);
    tp.x = mapClientXToTouchpad(x, pad);
    tp.y = mapClientYToTouchpad(y, pad);
    needsRedraw_.store(true);
    if (frameReadyEvent_) SetEvent(frameReadyEvent_);
    emitTouchState();
}

void D3D11Renderer::handlePointerMove(DWORD id, float x, float y, const FloatRect& pad) {
    for (int i = 0; i < 2; ++i) {
        auto& tp = activeTouches_[i];
        if (tp.psId >= 0 && tp.winId == id) {
            tp.clientX = x;
            tp.clientY = y;
            if (tp.trail.empty() || std::hypot(tp.trail.back().first - x, tp.trail.back().second - y) > 1.5f) {
                tp.trail.emplace_back(x, y);
                if (tp.trail.size() > 56) {
                    tp.trail.erase(tp.trail.begin());
                }
            }
            tp.x = mapClientXToTouchpad(x, pad);
            tp.y = mapClientYToTouchpad(y, pad);
            wakeTouchUi(3500.0);
            needsRedraw_.store(true);
            if (frameReadyEvent_) SetEvent(frameReadyEvent_);
            emitTouchState();
            break;
        }
    }
}

void D3D11Renderer::handlePointerUp(DWORD id, float x, float y) {
    const float dpiScale = std::max(1.0f, static_cast<float>(windowDpi_) / 96.0f);
    for (int i = 0; i < 2; ++i) {
        auto& tp = activeTouches_[i];
        if (tp.psId >= 0 && tp.winId == id) {
            const int64_t now = queryQpcNow();
            const double holdMs = qpcDeltaMs(tp.downQpc, now);
            const float dist = std::hypot(x - tp.startClientX, y - tp.startClientY);
            const bool isTap = (holdMs <= 220.0 && dist <= 16.0f * dpiScale);

            tp.psId = -1;
            tp.winId = 0;
            tp.x = 0;
            tp.y = 0;
            tp.trail.clear();

            if (isTap) {
                touchRipples_.push_back({ x, y, now });
                touchButtonDown_ = true;
                touchButtonReleaseAtQpc_ = now + (queryQpcFreq() * 60LL) / 1000LL;
            }
            wakeTouchUi(3500.0);
            needsRedraw_.store(true);
            if (frameReadyEvent_) SetEvent(frameReadyEvent_);
            emitTouchState();
            break;
        }
    }
}

void D3D11Renderer::emitTouchState() {
    if (!callbacks_.onTouchStateChange) return;
    TouchInputSnapshot snap;
    snap.touchIdNext = touchIdNext_;
    for (int i = 0; i < 2; ++i) {
        snap.touches[i].id = activeTouches_[i].psId;
        snap.touches[i].x = activeTouches_[i].x;
        snap.touches[i].y = activeTouches_[i].y;
    }
    snap.buttonPressed = touchButtonDown_;
    callbacks_.onTouchStateChange(snap);
}

void D3D11Renderer::setHudVisible(bool visible) {
    hudVisible_.store(visible);
    needsRedraw_.store(true);
    if (frameReadyEvent_) SetEvent(frameReadyEvent_);
}

void D3D11Renderer::setFullscreen(bool fullscreen) {
    pendingFullscreenValue_.store(fullscreen);
    pendingFullscreenToggle_.store(true);
    if (hwnd_) PostMessageW(hwnd_, WM_NULL, 0, 0);
}

void D3D11Renderer::setAllowTearing(bool allow) {
    allowTearing_.store(allow);
}

void D3D11Renderer::setVideoFormat(VideoFormatMode mode) {
    videoFormat_.store(static_cast<int32_t>(mode));
    needsRedraw_.store(true);
    if (frameReadyEvent_) SetEvent(frameReadyEvent_);
}

void D3D11Renderer::setBrightness(float brightness) {
    brightness_.store(std::clamp(brightness, 0.25f, 2.0f));
    needsRedraw_.store(true);
    if (frameReadyEvent_) SetEvent(frameReadyEvent_);
}

void D3D11Renderer::setWindowVisible(bool visible) {
    pendingVisibilityValue_.store(visible);
    pendingVisibilityChange_.store(true);
    if (hwnd_) PostMessageW(hwnd_, WM_NULL, 0, 0);
}

void D3D11Renderer::focusWindow() {
    pendingFocus_.store(true);
    if (hwnd_) PostMessageW(hwnd_, WM_NULL, 0, 0);
}

double D3D11Renderer::getPresentFps() const {
    std::lock_guard<std::mutex> sl(statsMutex_);
    return currentFps_;
}

double D3D11Renderer::getRenderAvgMs() const {
    std::lock_guard<std::mutex> sl(statsMutex_);
    return renderEma_.value;
}

double D3D11Renderer::getClientTotalAvgMs() const {
    std::lock_guard<std::mutex> sl(statsMutex_);
    return clientTotalEma_.value;
}

double D3D11Renderer::getQueueAvgMs() const {
    std::lock_guard<std::mutex> sl(statsMutex_);
    return queueEma_.value;
}

double D3D11Renderer::getDecodeAvgMs() const {
    std::lock_guard<std::mutex> sl(statsMutex_);
    return decodeEma_.value;
}

} // namespace peasyo::native
