export const SDR_VERTEX_SHADER_SOURCE = `#version 300 es
in vec2 a_position;
in vec2 a_texCoord;
out vec2 v_texCoord;

void main() {
  v_texCoord = a_texCoord;
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`;

export const SDR_FRAGMENT_SHADER_SOURCE = `#version 300 es
precision highp float;

in vec2 v_texCoord;
uniform sampler2D u_texY;
uniform sampler2D u_texU;
uniform sampler2D u_texV;
out vec4 outColor;

void main() {
  float y = texture(u_texY, v_texCoord).r;
  float u = texture(u_texU, v_texCoord).r - 0.5;
  float v = texture(u_texV, v_texCoord).r - 0.5;

  float c = max(y - 0.062745098, 0.0) * 1.16438356;
  float r = c + 1.59602678 * v;
  float g = c - 0.39176229 * u - 0.81296764 * v;
  float b = c + 2.01723214 * u;

  outColor = vec4(clamp(vec3(r, g, b), 0.0, 1.0), 1.0);
}
`;

export const SDR_NV12_FRAGMENT_SHADER_SOURCE = `#version 300 es
precision highp float;

in vec2 v_texCoord;
uniform sampler2D u_texY;
uniform sampler2D u_texUV;
out vec4 outColor;

void main() {
  float y = texture(u_texY, v_texCoord).r;
  vec2 uv = texture(u_texUV, v_texCoord).rg - vec2(0.5, 0.5);

  float c = max(y - 0.062745098, 0.0) * 1.16438356;
  float r = c + 1.59602678 * uv.y;
  float g = c - 0.39176229 * uv.x - 0.81296764 * uv.y;
  float b = c + 2.01723214 * uv.x;

  outColor = vec4(clamp(vec3(r, g, b), 0.0, 1.0), 1.0);
}
`;

export const HDR_VERTEX_SHADER_SOURCE = `#version 300 es
in vec2 a_position;
in vec2 a_texCoord;
out vec2 v_texCoord;

void main() {
  v_texCoord = a_texCoord;
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`;

export const HDR_FRAGMENT_SHADER_SOURCE = `#version 300 es
precision highp float;
precision highp usampler2D;

in vec2 v_texCoord;
uniform usampler2D u_texY;
uniform usampler2D u_texU;
uniform usampler2D u_texV;
out vec4 outColor;

vec3 pqToLinear(vec3 value) {
  const float m1 = 0.1593017578125;
  const float m2 = 78.84375;
  const float c1 = 0.8359375;
  const float c2 = 18.8515625;
  const float c3 = 18.6875;

  vec3 powered = pow(max(value, vec3(0.0)), vec3(1.0 / m2));
  vec3 numerator = max(powered - vec3(c1), vec3(0.0));
  vec3 denominator = max(vec3(c2) - vec3(c3) * powered, vec3(1e-6));
  return pow(numerator / denominator, vec3(1.0 / m1));
}

float bt2390EetfPq(float ePq) {
  const float kPqLw = 0.751827096247041;    // ST.2084 PQ(1000 / 10000)
  const float kPqLmax = 0.5806888810416109; // ST.2084 PQ(203 / 10000)
  const float kMaxLum = kPqLmax / kPqLw;
  const float kKs = 1.5 * kMaxLum - 0.5;

  float e1 = clamp(ePq / kPqLw, 0.0, 1.0);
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

vec3 bt2020ToBt709(vec3 c) {
  return vec3(
    1.6604910 * c.r - 0.5876411 * c.g - 0.0728499 * c.b,
   -0.1245505 * c.r + 1.1328999 * c.g - 0.0083494 * c.b,
   -0.0181508 * c.r - 0.1005789 * c.g + 1.1187297 * c.b
  );
}

vec3 linearToSrgb(vec3 value) {
  vec3 lower = value * 12.92;
  vec3 higher = 1.055 * pow(max(value, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055;
  vec3 cutoff = step(vec3(0.0031308), value);
  return mix(lower, higher, cutoff);
}

void main() {
  ivec2 ySize = textureSize(u_texY, 0);
  ivec2 uvSize = textureSize(u_texU, 0);
  ivec2 yCoord = min(ivec2(v_texCoord * vec2(ySize)), ySize - ivec2(1));
  ivec2 uvCoord = min(ivec2(v_texCoord * vec2(uvSize)), uvSize - ivec2(1));

  float yRaw = float(texelFetch(u_texY, yCoord, 0).r & 1023u);
  float uRaw = float(texelFetch(u_texU, uvCoord, 0).r & 1023u);
  float vRaw = float(texelFetch(u_texV, uvCoord, 0).r & 1023u);

  float y = clamp((yRaw - 64.0) / 876.0, 0.0, 1.0);
  float cb = clamp((uRaw - 512.0) / 896.0, -0.5, 0.5);
  float cr = clamp((vRaw - 512.0) / 896.0, -0.5, 0.5);

  vec3 pqRgb = clamp(vec3(
    y + 1.4746 * cr,
    y - 0.164553 * cb - 0.571353 * cr,
    y + 1.8814 * cb
  ), 0.0, 1.0);

  vec3 linear2020 = pqToLinear(pqRgb);
  float maxRgb = max(linear2020.r, max(linear2020.g, linear2020.b));
  vec3 mapped2020 = vec3(0.0);
  if (maxRgb > 1e-7) {
    float peakPq = max(pqRgb.r, max(pqRgb.g, pqRgb.b));
    float targetPq = bt2390EetfPq(peakPq);
    float targetLinear = pqToLinear(vec3(targetPq)).r;
    float scale = (targetLinear * (10000.0 / 203.0)) / maxRgb;
    mapped2020 = linear2020 * scale;
  }

  vec3 linear709 = bt2020ToBt709(mapped2020);
  float minC = min(linear709.r, min(linear709.g, linear709.b));
  if (minC < 0.0) {
    float luma709 = max(dot(linear709, vec3(0.2126, 0.7152, 0.0722)), 0.0);
    float t = clamp(luma709 / max(luma709 - minC, 1e-6), 0.0, 1.0);
    linear709 = mix(vec3(luma709), linear709, t);
  }
  float maxC = max(linear709.r, max(linear709.g, linear709.b));
  if (maxC > 1.0) {
    linear709 /= maxC;
  }

  vec3 srgb = linearToSrgb(clamp(linear709, 0.0, 1.0));
  outColor = vec4(srgb, 1.0);
}
`;

export const HDR_P010_FRAGMENT_SHADER_SOURCE = `#version 300 es
precision highp float;
precision highp usampler2D;

in vec2 v_texCoord;
uniform usampler2D u_texY;
uniform usampler2D u_texUV;
out vec4 outColor;

vec3 pqToLinear(vec3 value) {
  const float m1 = 0.1593017578125;
  const float m2 = 78.84375;
  const float c1 = 0.8359375;
  const float c2 = 18.8515625;
  const float c3 = 18.6875;

  vec3 powered = pow(max(value, vec3(0.0)), vec3(1.0 / m2));
  vec3 numerator = max(powered - vec3(c1), vec3(0.0));
  vec3 denominator = max(vec3(c2) - vec3(c3) * powered, vec3(1e-6));
  return pow(numerator / denominator, vec3(1.0 / m1));
}

float bt2390EetfPq(float ePq) {
  const float kPqLw = 0.751827096247041;    // ST.2084 PQ(1000 / 10000)
  const float kPqLmax = 0.5806888810416109; // ST.2084 PQ(203 / 10000)
  const float kMaxLum = kPqLmax / kPqLw;
  const float kKs = 1.5 * kMaxLum - 0.5;

  float e1 = clamp(ePq / kPqLw, 0.0, 1.0);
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

vec3 bt2020ToBt709(vec3 c) {
  return vec3(
    1.6604910 * c.r - 0.5876411 * c.g - 0.0728499 * c.b,
   -0.1245505 * c.r + 1.1328999 * c.g - 0.0083494 * c.b,
   -0.0181508 * c.r - 0.1005789 * c.g + 1.1187297 * c.b
  );
}

vec3 linearToSrgb(vec3 value) {
  vec3 lower = value * 12.92;
  vec3 higher = 1.055 * pow(max(value, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055;
  vec3 cutoff = step(vec3(0.0031308), value);
  return mix(lower, higher, cutoff);
}

void main() {
  ivec2 ySize = textureSize(u_texY, 0);
  ivec2 uvSize = textureSize(u_texUV, 0);
  ivec2 yCoord = min(ivec2(v_texCoord * vec2(ySize)), ySize - ivec2(1));
  ivec2 uvCoord = min(ivec2(v_texCoord * vec2(uvSize)), uvSize - ivec2(1));

  // P010 stores 10-bit samples in the upper 10 bits of each 16-bit lane
  float yRaw = float(texelFetch(u_texY, yCoord, 0).r >> 6u);
  uvec2 uvRaw = texelFetch(u_texUV, uvCoord, 0).rg >> uvec2(6u);

  float y = clamp((yRaw - 64.0) / 876.0, 0.0, 1.0);
  float cb = clamp((float(uvRaw.r) - 512.0) / 896.0, -0.5, 0.5);
  float cr = clamp((float(uvRaw.g) - 512.0) / 896.0, -0.5, 0.5);

  vec3 pqRgb = clamp(vec3(
    y + 1.4746 * cr,
    y - 0.164553 * cb - 0.571353 * cr,
    y + 1.8814 * cb
  ), 0.0, 1.0);

  vec3 linear2020 = pqToLinear(pqRgb);
  float maxRgb = max(linear2020.r, max(linear2020.g, linear2020.b));
  vec3 mapped2020 = vec3(0.0);
  if (maxRgb > 1e-7) {
    float peakPq = max(pqRgb.r, max(pqRgb.g, pqRgb.b));
    float targetPq = bt2390EetfPq(peakPq);
    float targetLinear = pqToLinear(vec3(targetPq)).r;
    float scale = (targetLinear * (10000.0 / 203.0)) / maxRgb;
    mapped2020 = linear2020 * scale;
  }

  vec3 linear709 = bt2020ToBt709(mapped2020);
  float minC = min(linear709.r, min(linear709.g, linear709.b));
  if (minC < 0.0) {
    float luma709 = max(dot(linear709, vec3(0.2126, 0.7152, 0.0722)), 0.0);
    float t = clamp(luma709 / max(luma709 - minC, 1e-6), 0.0, 1.0);
    linear709 = mix(vec3(luma709), linear709, t);
  }
  float maxC = max(linear709.r, max(linear709.g, linear709.b));
  if (maxC > 1.0) {
    linear709 /= maxC;
  }

  vec3 srgb = linearToSrgb(clamp(linear709, 0.0, 1.0));
  outColor = vec4(srgb, 1.0);
}
`;

export const FSR_VERTEX_SHADER_SOURCE = `#version 300 es
in vec2 a_position;
in vec2 a_texCoord;
out vec2 v_texCoord;

void main() {
  v_texCoord = a_texCoord;
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`;

export const FSR_FRAGMENT_SHADER_SOURCE = `#version 300 es
precision highp float;

uniform vec2 u_resolution;
uniform float u_sharpness;
uniform sampler2D u_source;
out vec4 outColor;

#define FSR_RCAS_LIMIT (0.25 - (1.0 / 16.0))

vec4 fsrRcasLoad(vec2 p) {
  vec2 uv = p / u_resolution.xy;
  uv.y = 1.0 - uv.y;
  return texture(u_source, uv);
}

float fsrRcasCon(float sharpness) {
  return exp2(-sharpness);
}

vec3 fsrRcas(vec2 ip, float con) {
  vec3 b = fsrRcasLoad(ip + vec2(0.0, -1.0)).rgb;
  vec3 d = fsrRcasLoad(ip + vec2(-1.0, 0.0)).rgb;
  vec3 e = fsrRcasLoad(ip).rgb;
  vec3 f = fsrRcasLoad(ip + vec2(1.0, 0.0)).rgb;
  vec3 h = fsrRcasLoad(ip + vec2(0.0, 1.0)).rgb;

  vec3 mn4 = min(b, min(f, h));
  vec3 mx4 = max(b, max(f, h));
  vec2 peakC = vec2(1.0, -4.0);
  vec3 hitMin = mn4 / max(vec3(1e-5), 4.0 * mx4);
  vec3 hitMaxDenominator = min(4.0 * mn4 + peakC.y, vec3(-1e-5));
  vec3 hitMax = (peakC.x - mx4) / hitMaxDenominator;
  vec3 lobeRGB = max(-hitMin, hitMax);
  float lobe = max(
    -FSR_RCAS_LIMIT,
    min(max(lobeRGB.r, max(lobeRGB.g, lobeRGB.b)), 0.0)
  ) * con;

  return (lobe * (b + d + h + f) + e) / (4.0 * lobe + 1.0);
}

void main() {
  float con = fsrRcasCon(u_sharpness);
  vec3 color = fsrRcas(gl_FragCoord.xy, con);
  outColor = vec4(color, 1.0);
}
`;
