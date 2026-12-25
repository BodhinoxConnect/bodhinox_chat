// Khaga as a real 3D body, drawn with WebGL: the same mark as support/khaga-sun-3d.tsx (eight petals, cream ring,
// dark face, two eyes) but as shapes with thickness under one studio light, so its shine and shadows move as it
// turns. Units: 1 here is 10 units of the 48-unit logo, centred on the face. This file only draws the pose it is
// given; how Khaga behaves is in khaga-orb.tsx.

export const PETALS = 8;

export interface KhagaPose {
  /** Head turn in radians: right, down, clockwise. */
  yaw: number; pitch: number; roll: number;
  /** Height off its resting place, size, and squash (above 1 is taller and thinner). */
  y: number; scale: number; squash: number;
  /** The crown's turn. */
  crown: number;
  /** 0 asleep, 1 awake. */
  wake: number;
  petals: { open: number; curl: number; length: number; sway: number; lit: number }[];
  /** Where the eyes look inside the face, in logo units. */
  lookX: number; lookY: number;
  /** Left and right eye: half width, half height and bend (up is asleep, down is glad). */
  eyes: { w: number; h: number; bend: number }[];
}

const VERTEX = `#version 300 es
in vec3 aPos; in vec3 aNormal; in float aAlong;
uniform mat3 uTurn; uniform vec3 uSize; uniform float uY, uAspect;
uniform float uAngle; uniform vec4 uPetal; uniform bool uIsPetal;
out vec3 vWorld, vNormal, vLocal; out float vAlong;
const float EYE = 8.5; const float REACH = 3.1;
vec2 spin(vec2 p, float a) { float c = cos(a), s = sin(a); return vec2(c * p.x - s * p.y, s * p.x + c * p.y); }
void main() {
  vec3 p = aPos, n = aNormal;
  if (uIsPetal) {
    // Hinged at the ring, bending more towards the tip; then swayed, then put in its place round the crown.
    float reach = (p.y - 1.3) * uPetal.z;
    float bend = uPetal.x + uPetal.y * clamp(reach, 0.0, 1.2);
    vec2 yz = spin(vec2(reach, p.z), bend);
    p = vec3(p.x, 1.3 + yz.x, yz.y - 0.06);
    n = vec3(n.x, spin(n.yz, bend));
    p.xy = vec2(0.0, 1.3) + spin(p.xy - vec2(0.0, 1.3), uPetal.w); n.xy = spin(n.xy, uPetal.w);
    p.xy = spin(p.xy, uAngle); n.xy = spin(n.xy, uAngle);
  }
  vLocal = p; vAlong = aAlong;
  vNormal = uTurn * n;
  vWorld = uTurn * p * uSize + vec3(0.0, uY, 0.0);
  float w = EYE - vWorld.z;
  gl_Position = vec4(vWorld.xy * EYE / REACH, (EYE - 4.0 - vWorld.z) * 0.1 * w, w);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
in vec3 vWorld, vNormal, vLocal; in float vAlong;
uniform mat3 uTurn; uniform int uPart; uniform float uWake, uLit; uniform vec2 uLook; uniform vec3 uEye[2];
out vec4 outColor;
const vec3 KEY = vec3(-0.396, 0.585, 0.708);

// The studio it stands in: warm floor, pale ceiling, a soft light box up left and a thin one on the right.
float box(vec3 d, vec3 at, vec2 size, float soft) {
  float f = dot(d, at);
  if (f <= 0.0) return 0.0;
  vec3 u = normalize(cross(vec3(0.0, 1.0, 0.0), at)); vec3 v = cross(at, u);
  vec2 q = abs(vec2(dot(d, u), dot(d, v)) / f) - size;
  return 1.0 - smoothstep(-soft, soft, length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - 0.12);
}
vec3 studio(vec3 d, float soft) {
  vec3 c = mix(vec3(0.62, 0.24, 0.07), vec3(0.60, 0.58, 0.60), smoothstep(-0.7, 0.8, d.y));
  c += vec3(3.2, 3.1, 2.9) * box(d, KEY, vec2(0.34, 0.20), soft);
  c += vec3(1.7, 1.25, 0.85) * box(d, normalize(vec3(0.92, 0.10, 0.18)), vec2(0.10, 0.75), soft);
  return c;
}
float fresnel(float nv, float f0) { return f0 + (1.0 - f0) * pow(1.0 - nv, 5.0); }

// One eye: a bar with round ends that can shorten, widen and bend.
float eye(vec2 p, vec3 e) {
  p.y -= e.z * (p.x * p.x - e.x * e.x * 0.5);
  float r = min(e.x, e.y);
  vec2 q = abs(p) - vec2(e.x, e.y) + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

void main() {
  vec3 n = normalize(vNormal);
  vec3 v = normalize(vec3(0.0, 0.0, 8.5) - vWorld);
  if (dot(n, v) < 0.0) n = -n;
  float nv = clamp(dot(n, v), 0.0, 1.0);
  vec3 r = reflect(-v, n);
  float key = dot(n, KEY);
  float wrap = clamp((key + 0.45) / 1.45, 0.0, 1.0);
  vec3 fill = mix(vec3(0.60, 0.30, 0.14), vec3(0.66, 0.64, 0.66), n.y * 0.5 + 0.5);
  float far = length(vLocal.xy);
  vec3 c;

  if (uPart == 0) { // petal
    vec3 skin = mix(vec3(1.0, 0.130, 0.0), vec3(1.0, 0.225, 0.0), smoothstep(0.0, 0.5, vAlong));
    skin = mix(skin, vec3(1.0, 0.43, 0.008), smoothstep(0.4, 1.0, vAlong));
    // The ring's shadow at the foot of the petal.
    float shade = mix(0.55, 1.0, smoothstep(1.42, 1.86, far + max(vLocal.z, 0.0) * 0.8));
    c = skin * (vec3(0.62, 0.50, 0.40) + fill * 0.25 + vec3(0.95, 0.90, 0.80) * wrap * wrap) * shade;
    // Light comes through the thin edges.
    c += vec3(1.0, 0.40, 0.02) * pow(1.0 - nv, 2.2) * 0.5 * shade;
    c += studio(r, 0.22) * vec3(1.0, 0.70, 0.35) * fresnel(nv, 0.045) * 0.5 * shade;
    c += vec3(1.0, 0.50, 0.10) * uLit * (0.35 + 0.65 * vAlong);
  } else if (uPart == 1 || uPart == 2) { // the orange lip and back, the cream ring
    vec3 skin = uPart == 1 ? vec3(1.0, 0.150, 0.0) : vec3(1.0, 0.86, 0.62);
    c = skin * (fill * (uPart == 1 ? 0.75 : 0.58) + vec3(0.92, 0.88, 0.80) * wrap);
    if (uPart == 2) c *= mix(vec3(0.60, 0.42, 0.26), vec3(1.0), smoothstep(1.10, 1.22, far));
    c += studio(r, 0.10) * (uPart == 1 ? vec3(1.0, 0.60, 0.25) : vec3(1.0)) * fresnel(nv, 0.05) * 0.85;
  } else { // the face: eyes set inside a dome of dark glass
    vec3 localN = transpose(uTurn) * n, localV = transpose(uTurn) * v;
    vec3 ray = refract(-localV, localN, 0.74);
    vec2 inside = (vLocal + ray * ((0.10 - vLocal.z) / ray.z)).xy * 10.0;
    c = mix(vec3(0.008, 0.008, 0.007), vec3(0.055, 0.052, 0.045), smoothstep(11.0, -4.0, length(inside - vec2(-3.5, 5.0))));
    c += vec3(0.95, 0.24, 0.03) * 0.42 * exp(-dot(inside - vec2(0.0, -12.5), inside - vec2(0.0, -12.5)) * 0.022) * (0.15 + 0.85 * uWake);
    vec2 at = inside - uLook;
    float d = min(eye(at - vec2(-4.0, 0.2), uEye[0]), eye(at - vec2(4.0, 0.2), uEye[1]));
    float edge = fwidth(d) * 0.75;
    c += vec3(1.0, 0.72, 0.42) * 0.16 * exp(-max(d, 0.0) * 0.75) * uWake;
    vec3 lamp = mix(vec3(1.0, 0.80, 0.55), vec3(1.0, 0.965, 0.86), smoothstep(0.0, -0.9, d));
    c = mix(c, lamp * mix(0.75, 1.0, uWake), 1.0 - smoothstep(-edge, edge, d));
    c *= smoothstep(1.16, 1.02, far) * 0.75 + 0.25;
    float f = fresnel(nv, 0.05);
    // The light box on the glass, brighter towards the top.
    c += vec3(0.30, 0.295, 0.28) * box(r, KEY, vec2(0.30, 0.13), 0.24) * smoothstep(0.2, 0.9, r.y) + studio(r, 0.24) * f * 0.30;
  }
  c *= mix(0.42, 1.0, uWake);
  // Too much light: the orange keeps its colour, the rest goes towards white.
  float peak = max(c.r, max(c.g, c.b));
  if (uPart < 2) c = mix(c / max(peak, 1.0), vec3(1.0, 0.86, 0.55), clamp(peak - 1.35, 0.0, 1.0) * 0.45);
  else c = mix(c, vec3(1.0), max(peak - 1.0, 0.0) * 0.35);
  outColor = vec4(pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2)), 1.0);
}`;

type Vec = [number, number, number];
/** position (3), normal (3), along (1) per vertex, for a grid of points; normals come from the neighbours. */
function surface(rows: number, cols: number, at: (i: number, j: number) => Vec) {
  const data: number[] = []; const index: number[] = [];
  for (let i = 0; i <= rows; i++) {
    for (let j = 0; j <= cols; j++) {
      const p = at(i / rows, j / cols);
      const e = 1e-3;
      const [a, b] = [at(Math.max(i / rows - e, 0), j / cols), at(Math.min(i / rows + e, 1), j / cols)];
      const [c, d] = [at(i / rows, j / cols - e), at(i / rows, j / cols + e)];
      const s: Vec = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]; const t: Vec = [d[0] - c[0], d[1] - c[1], d[2] - c[2]];
      const n: Vec = [s[1] * t[2] - s[2] * t[1], s[2] * t[0] - s[0] * t[2], s[0] * t[1] - s[1] * t[0]];
      const l = Math.hypot(...n) || 1;
      data.push(...p, n[0] / l, n[1] / l, n[2] / l, i / rows);
      if (i < rows && j < cols) { const k = i * (cols + 1) + j; index.push(k, k + cols + 1, k + 1, k + 1, k + cols + 1, k + cols + 2); }
    }
  }
  return { data: new Float32Array(data), index: new Uint16Array(index) };
}

/** The logo's petal outline, blown up like a cushion with a soft crease down its front. */
const petal = () => surface(26, 20, (i, j) => {
  const t = 1 - (0.002 + i * 0.996); const k = 1 - t;
  const half = (3 * k * k * t * 3.4 + 3 * k * t * t * 4.6) / 10;
  const y = 2.4 - (k ** 3 * 0.5 + 3 * k * k * t * 4.6 + 3 * k * t * t * 7.4 + t ** 3 * 11.2) / 10;
  const a = j * Math.PI * 2; const across = Math.cos(a);
  const thick = half * 0.62 * (1 - 0.2 * Math.exp(-across * across * 14) * (Math.sin(a) > 0 ? 1 : 0));
  return [half * across, y, thick * Math.sin(a)];
});
/** A profile (radius, depth) turned round the middle. */
const lathe = (rows: number, profile: (i: number) => [number, number]) => surface(rows, 72, (i, j) => {
  const [r, z] = profile(i); const a = j * Math.PI * 2;
  return [r * Math.cos(a), r * Math.sin(a), z];
});
const tube = (radius: number, wide: number, deep: number, z: number) => lathe(18, (i) => [radius + wide * Math.cos(i * Math.PI * 2), z + deep * Math.sin(i * Math.PI * 2)]);

const UNIFORMS = ['uTurn', 'uSize', 'uY', 'uAngle', 'uPetal', 'uIsPetal', 'uPart', 'uWake', 'uLit', 'uLook', 'uEye'] as const;

/** Puts a canvas in `host` and returns how to draw on it, or null where WebGL 2 is not available. */
export function createKhaga3D(host: HTMLElement, onLost: () => void) {
  const canvas = document.createElement('canvas');
  const gl = canvas.getContext('webgl2', { alpha: true, antialias: true, premultipliedAlpha: true });
  if (!gl) return null;
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  const u = Object.fromEntries(UNIFORMS.map((name) => [name, gl.getUniformLocation(program, name)])) as Record<(typeof UNIFORMS)[number], WebGLUniformLocation | null>;

  const mesh = ({ data, index }: { data: Float32Array; index: Uint16Array }) => {
    const array = gl.createVertexArray();
    gl.bindVertexArray(array);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    for (const [name, size, offset] of [['aPos', 3, 0], ['aNormal', 3, 12], ['aAlong', 1, 24]] as const) {
      const at = gl.getAttribLocation(program, name);
      gl.enableVertexAttribArray(at);
      gl.vertexAttribPointer(at, size, gl.FLOAT, false, 28, offset);
    }
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, index, gl.STATIC_DRAW);
    return { array, count: index.length };
  };
  const show = (m: ReturnType<typeof mesh>, part: number) => {
    gl.uniform1i(u.uPart, part);
    gl.bindVertexArray(m.array);
    gl.drawElements(gl.TRIANGLES, m.count, gl.UNSIGNED_SHORT, 0);
  };
  const leaf = mesh(petal());
  const lip = mesh(tube(1.42, 0.10, 0.17, 0.04));
  const ring = mesh(tube(1.265, 0.155, 0.20, 0.13));
  const glass = mesh(lathe(14, (i) => { const r = 1.17 * i; return [r, 0.16 + Math.sqrt(3.94 - r * r) - Math.sqrt(3.94 - 1.17 * 1.17)]; }));
  const back = mesh(lathe(10, (i) => [1.44 * Math.sin(i * Math.PI / 2), 0.02 - 0.5 * Math.cos(i * Math.PI / 2)]));

  gl.enable(gl.DEPTH_TEST);
  gl.clearColor(0, 0, 0, 0);
  const lost = (e: Event) => { e.preventDefault(); onLost(); };
  canvas.addEventListener('webglcontextlost', lost);
  host.append(canvas);

  return {
    canvas,
    /** `pixels`: the picture's side, for a canvas that is not on the page. */
    draw(pose: KhagaPose, pixels?: number) {
      const side = pixels ?? Math.round(canvas.clientWidth * Math.min(window.devicePixelRatio || 1, 2));
      if (side && canvas.width !== side) { canvas.width = side; canvas.height = side; gl.viewport(0, 0, side, side); }
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      const [sy, cy, sx, cx, sz, cz] = [Math.sin(pose.yaw), Math.cos(pose.yaw), Math.sin(pose.pitch), Math.cos(pose.pitch), Math.sin(-pose.roll), Math.cos(-pose.roll)];
      // Roll, then pitch, then yaw; columns first.
      gl.uniformMatrix3fv(u.uTurn, false, [
        cy * cz + sy * sx * sz, cx * sz, -sy * cz + cy * sx * sz,
        -cy * sz + sy * sx * cz, cx * cz, sy * sz + cy * sx * cz,
        sy * cx, -sx, cy * cx,
      ]);
      const thin = pose.scale / Math.sqrt(pose.squash);
      gl.uniform3f(u.uSize, thin, pose.scale * pose.squash, thin);
      gl.uniform1f(u.uY, pose.y);
      gl.uniform1f(u.uWake, pose.wake);
      gl.uniform2f(u.uLook, pose.lookX, pose.lookY);
      gl.uniform3fv(u.uEye, pose.eyes.flatMap((e) => [e.w, e.h, e.bend]));
      gl.uniform1i(u.uIsPetal, 1);
      pose.petals.forEach((p, i) => {
        gl.uniform1f(u.uAngle, pose.crown - (i / PETALS) * Math.PI * 2);
        gl.uniform4f(u.uPetal, p.open, p.curl, p.length, p.sway);
        gl.uniform1f(u.uLit, p.lit);
        show(leaf, 0);
      });
      gl.uniform1i(u.uIsPetal, 0);
      show(back, 1); show(lip, 1); show(ring, 2); show(glass, 3);
    },
    destroy() {
      canvas.removeEventListener('webglcontextlost', lost);
      canvas.remove();
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    },
  };
}
