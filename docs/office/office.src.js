// The office behind the page: two people build one toolbar at the same bench. Jonas's agent carries his piece, and the relay between them says stop.
// Everything is a function of the beat: 0 the opening, 1 to 5 the steps of the session, 6 to 9 the cases below. The models in ../models come from bake.py. Build: see build.sh
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

const canvas = document.getElementById('office'), calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
const { PI, sin, cos, floor, min, max, abs, hypot, atan2, exp } = Math;
const clamp = (x, a = 0, b = 1) => min(b, max(a, x)), smooth = (x) => x * x * (3 - 2 * x), ramp = (x, a, b) => smooth(clamp((x - a) / (b - a))), mix = (a, b, f) => a + (b - a) * f;
/** The value at beat b of a property that has one value per beat: numbers, or lists of numbers. */
const at = (list, b) => { const i = min(floor(b), list.length - 1), j = min(i + 1, list.length - 1), f = smooth(b - floor(b)); return Array.isArray(list[i]) ? list[i].map((v, k) => mix(v, list[j][k], f)) : mix(list[i], list[j], f); };
const V = (...p) => new THREE.Vector3(...p);

let renderer; // without one the page is complete: no WebGL, a graphics card played by the processor, or a visitor who saves data
if (!navigator.connection?.saveData) try { renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance', failIfMajorPerformanceCaveat: true }); } catch { /* the page as it is */ }
if (renderer) document.documentElement.classList.add('has-office'), start().catch((e) => { document.documentElement.classList.remove('has-office'); renderer.dispose(); console.error(e); });

/** Reads one file of models: the counterpart of pack() in bake.py. */
async function load(file) {
  const get = () => fetch(`models/${file}.bin`), reply = await get().catch(get); // one more try, for a network that stumbles
  if (!reply.ok) throw new Error(`models/${file}.bin: ${reply.status}`);
  const data = new Uint8Array(await new Response(reply.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()), length = new DataView(data.buffer).getUint32(0, true); let at = 4 + length; const out = {};
  const low = (n, k) => data[at + n] | data[at + n + k] << 8, linear = Float32Array.from({ length: 256 }, (_, i) => new THREE.Color().setRGB(i / 255, 0, 0, THREE.SRGBColorSpace).r);
  for (const [name, bone, part, kind, n, m, x, y, z, w, h, d] of JSON.parse(new TextDecoder().decode(data.subarray(4, at)))) {
    const position = new Float32Array(n * 3), normal = new Float32Array(n * 3), color = new Float32Array(n * 3), index = new Uint16Array(m), origin = [x, y, z], size = [w, h, d];
    for (let k = 0; k < 3; k++) for (let i = 0, v = 0; i < n; i++) { v = v + low(k * n + i, n * 3) & 65535; position[i * 3 + k] = origin[k] + v / 65535 * size[k]; } at += n * 6;
    for (let i = 0, u = 0, v = 0; i < n; i++) { u = u + data[at + i] << 24 >> 24; v = v + data[at + n + i] << 24 >> 24; let a = u / 127, b = v / 127; const c = 1 - abs(a) - abs(b); if (c < 0) [a, b] = [(1 - abs(b)) * (a < 0 ? -1 : 1), (1 - abs(a)) * (b < 0 ? -1 : 1)]; const l = hypot(a, b, c); normal.set([a / l, b / l, c / l], i * 3); } at += n * 2;
    for (let k = 0; k < 3; k++) for (let i = 0, v = 0; i < n; i++) { v = v + data[at + k * n + i] & 255; color[i * 3 + k] = linear[v]; } at += n * 3;
    for (let i = 0, v = 0; i < m; i++) { v = v + low(i, m) & 65535; index[i] = v; } at += m * 2;
    const geometry = new THREE.BufferGeometry(); for (const [k, a] of Object.entries({ position, normal, color })) geometry.setAttribute(k, new THREE.BufferAttribute(a, 3)); geometry.setIndex(new THREE.BufferAttribute(index, 1)); (out[name] ??= []).push({ bone, part, kind, geometry });
  }
  return out;
}

async function start() {
  const models = Object.assign({}, ...await Promise.all(['jonas', 'maya', 'ade', 'lena', 'tom', 'robot', 'relay', 'props', 'props2'].map(load)));
  await document.fonts.ready; await document.fonts.load('600 40px "Schibsted Grotesk"');
  let ratio = min(devicePixelRatio, 1.75), pace = 0; renderer.setPixelRatio(ratio);
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.shadowMap.enabled = true;
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(26, 1, 1, 80);
  scene.background = new THREE.Color('#d5dfe1'); scene.fog = new THREE.Fog('#d5dfe1', 24, 46);
  const daylight = () => { scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), .04).texture; }; daylight();
  canvas.addEventListener('webglcontextrestored', daylight); // phones take the picture away from a page in the background; three.js brings back the rest

  /* materials: the models bring their colours, these bring what they are made of */
  const made = { vertexColors: true }, stuff = {
    cloth: new THREE.MeshPhysicalMaterial({ ...made, roughness: .95, sheen: .5, sheenRoughness: .6, sheenColor: '#ffffff' }), skin: new THREE.MeshPhysicalMaterial({ ...made, roughness: .55, sheen: .35, sheenRoughness: .5, sheenColor: '#ff9d80' }), hair: new THREE.MeshStandardMaterial({ ...made, roughness: .5 }),
    gloss: new THREE.MeshPhysicalMaterial({ ...made, roughness: .16, clearcoat: 1, clearcoatRoughness: .05 }), plastic: new THREE.MeshPhysicalMaterial({ ...made, roughness: .42, clearcoat: .35, clearcoatRoughness: .25 }), gloss2: new THREE.MeshPhysicalMaterial({ ...made, roughness: .32, clearcoat: .7, clearcoatRoughness: .18, emissive: '#ff9500', emissiveIntensity: 0 }),
    matte: new THREE.MeshStandardMaterial({ ...made, roughness: .78 }), metal: new THREE.MeshStandardMaterial({ ...made, roughness: .32, metalness: .75 }), glow: new THREE.MeshBasicMaterial({ ...made, toneMapped: false }) };
  const mat = (color, roughness = .82, more) => new THREE.MeshStandardMaterial({ color, roughness, ...more });
  const petrol = mat('#24434c', .6), dark = mat('#141d21', .4);
  const put = (geometry, material, x = 0, y = 0, z = 0, parent = scene) => { const m = new THREE.Mesh(geometry, material); m.position.set(x, y, z); m.castShadow = m.receiveShadow = true; parent.add(m); return m; };
  const group = (x = 0, y = 0, z = 0, ry = 0, parent = scene) => { const g = new THREE.Group(); g.position.set(x, y, z); g.rotation.y = ry; parent.add(g); return g; };
  const box = (w, h, d, r = .03) => new RoundedBoxGeometry(w, h, d, 4, min(r, w / 2.01, h / 2.01, d / 2.01));
  const drawn = (w, h, draw, scale = 256) => { const c = document.createElement('canvas'); c.width = w * scale; c.height = h * scale; const g = c.getContext('2d'); draw(g, c.width, c.height); const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8; return t; };
  const part = ({ kind, geometry }, parent, material = stuff[kind]) => { const m = put(geometry, material, 0, 0, 0, parent); if (kind === 'glow') m.castShadow = m.receiveShadow = false; return m; };
  /** One of the things of the office, put somewhere: a group with its pieces. */
  const thing = (name, x = 0, y = 0, z = 0, ry = 0, parent = scene, scale = 1) => { const g = group(x, y, z, ry, parent); g.scale.setScalar(scale); for (const p of models[name]) { const m = part(p, g); if (p.part) (g.parts ??= {})[p.part] = m; } return g; };
  /** The soft dark that gathers under what stands on the floor. */
  const soft = drawn(1, 1, (g, W) => { const r = g.createRadialGradient(W / 2, W / 2, 0, W / 2, W / 2, W / 2); for (let i = 0; i <= 10; i++) r.addColorStop(i / 10, `rgba(22,18,16,${(.5 * (1 - i / 10) ** 1.8).toFixed(3)})`); g.fillStyle = r; g.fillRect(0, 0, W, W); }, 128);
  const shade = (w, d, parent = scene, y = .034, strength = 1) => { const m = put(new THREE.PlaneGeometry(w, d), new THREE.MeshBasicMaterial({ map: soft, transparent: true, depthWrite: false, opacity: strength, toneMapped: false }), 0, y, 0, parent); m.rotation.x = -PI / 2; m.castShadow = m.receiveShadow = false; return m; };

  /* the room: a wooden floor, a wall with panels, a rug, and a window that only its light shows */
  const planks = drawn(4, 4, (g, W) => { const rows = 10, h = W / rows; let seed = 3; const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647; for (let i = 0; i < rows; i++) { let x = -rnd() * W * .4; while (x < W) { const w = W * (.36 + rnd() * .22), l = 72 + rnd() * 7; g.fillStyle = `hsl(${31 + rnd() * 4} ${38 + rnd() * 6}% ${l}%)`; g.fillRect(x, i * h, w, h); g.strokeStyle = `hsl(29 40% ${l - 7}% / .35)`; g.lineWidth = 1.5; for (let k = 0; k < 4; k++) { const y = i * h + h * (.15 + rnd() * .7), q = rnd() * 9; g.beginPath(); g.moveTo(x + 8, y); g.bezierCurveTo(x + w * .3, y + q, x + w * .6, y - q, x + w - 8, y); g.stroke(); } g.fillStyle = 'hsl(27 34% 52% / .75)'; g.fillRect(x, i * h, 2.5, h); x += w; } g.fillStyle = 'hsl(27 34% 52% / .75)'; g.fillRect(0, i * h, W, 2.5); } });
  planks.wrapS = planks.wrapT = THREE.RepeatWrapping; planks.repeat.set(60 / 5, 40 / 5);
  put(new THREE.PlaneGeometry(60, 40), new THREE.MeshPhysicalMaterial({ map: planks, roughness: .62, clearcoat: .12, clearcoatRoughness: .5 }), 0, 0, 0).rotation.x = -PI / 2;
  put(new THREE.PlaneGeometry(60, 24), mat('#dbe6e6', .95), 0, 12, -5.2);
  const panel = mat('#9db8b6', .8), rim = mat('#f3f1ea', .6); put(box(60, 1.25, .05, .01), panel, 0, .62, -5.18); put(box(60, .09, .1, .035), rim, 0, 1.28, -5.15); put(box(60, .2, .09, .03), rim, 0, .1, -5.15);
  const boards = new THREE.InstancedMesh(box(1.0, .72, .04, .018), mat('#a9c2c0', .8), 26); for (let i = 0; i < 26; i++) boards.setMatrixAt(i, new THREE.Matrix4().setPosition((i - 12.5) * 1.18, .72, -5.15)); boards.receiveShadow = boards.castShadow = true; boards.frustumCulled = false; scene.add(boards);
  thing('rug', 0, 0, -.35).scale.y = .55;
  const window_ = group(-9.5, 0, 1.2, PI / 2), unseen = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false });
  for (const [x, y, w, h] of [[0, 8.6, 9, .5], [0, 1.2, 9, 2.4], [-4.4, 5, .5, 8], [-1.5, 5, .14, 8], [1.5, 5, .14, 8], [4.4, 5, .5, 8], [0, 5.2, 9, .14]]) put(box(w, h, .1, .01), unseen, x, y, 0, window_);

  /* light: a sun that crosses the day, the sky, the lamps of the evening */
  const sun = new THREE.DirectionalLight('#fff', 3); sun.castShadow = true; sun.shadow.mapSize.set(2048, 2048); sun.shadow.radius = 5; sun.shadow.normalBias = .025; sun.shadow.bias = -.0002;
  Object.assign(sun.shadow.camera, { left: -9, right: 9, top: 7, bottom: -7, near: 1, far: 50 }); scene.add(sun, sun.target);
  const sky = new THREE.HemisphereLight('#e6f1f4', '#b89a78', 1); scene.add(sky);

  /* desks */
  const lamps = [], TOP = .77;
  const desk = (x, z, ry, mug) => {
    const d = thing('desk', x, 0, z, ry); shade(2.5, 1.6, d); thing(mug, -.62, TOP, .16, 1.9, d);
    thing('laptop', 0, TOP, .02, PI, d, .9);
    const lamp = thing('lamp', .72, TOP, .12, -.5, d), glow = new THREE.PointLight('#ffd39a', 0, 4.5); glow.position.set(-.1, .3, .1); lamp.add(glow); lamps.push(glow); return d;
  };
  const deskJ = desk(-4.3, -1.2, .42, 'mugblue'), deskM = desk(4.75, -1.2, -.42, 'mugrose'), deskL = desk(3.0, -3.7, -.12, 'mugpale');

  /* what makes it a place */
  thing('broad', -6.4, 0, -3.7, 0, scene, 1.25); shade(1.5, 1.5, group(-6.4, 0, -3.7)); thing('slim', 6.75, 0, -3.3, 0, scene, 1.35); shade(1.4, 1.4, group(6.75, 0, -3.3)); thing('broad', 5.75, 0, -4.5, 2, scene, .95); shade(1, 1, group(5.75, 0, -4.5));
  thing('shelf', -2.75, 0, -4.88, 0, scene, 1.05); shade(3, 1.1, group(-2.75, 0, -4.7)); thing('slim', -3.55, 1.07, -4.88, .8, scene, .42); thing('mugpale', -2.1, 1.1, -4.8);
  const bag = group(4.5, 0, -3.55, -.3); thing('beanbag', 0, 0, 0, 0, bag, 1.12); shade(1.9, 1.9, bag); const lap = thing('laptop', 0, .56, .3, PI, bag, .8); lap.rotation.x = .1;
  const clock = thing('clock', 4.55, 2.14, -5.14, 0, scene, .9), hand = (l, w, z) => { const p = group(0, 0, z, 0, clock); put(box(w, l, .012, .005), dark, 0, l / 2 - .05, 0, p).castShadow = false; return p; }, hours = hand(.25, .04, .1), minutes = hand(.35, .026, .115); put(new THREE.SphereGeometry(.03, 20, 14), mat('#ffb52e', .5), 0, 0, .115, clock).scale.z = .5;

  /* cables: they all end in the relay */
  const HUB = [.52, -2.3], cable = (points, width, material) => { const m = put(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points.map(([x, z, y = .055]) => V(x, y, z)), false, 'catmullrom', .35), 160, width, 8), material); return m; };
  const fromMaya = [[1.86, -.42, .3], [1.9, -1.02], [1.75, -1.75], [1.25, -2.2], [.85, -2.3, .12]], toJonas = [[.18, -2.3, .12], [-.35, -2.15], [-1.2, -1.85], [-1.85, -1.1], [-1.84, -.42, .3]], cord = mat('#33454b', .6);
  for (const p of [fromMaya, toJonas, [[3.7, -1.6], [2.8, -2.4], [1.7, -2.65], [.9, -2.5, .12]]]) cable(p, .021, cord);
  const live = [fromMaya, toJonas].map((p) => { const m = cable(p, .036, new THREE.MeshBasicMaterial({ color: '#ffb224', toneMapped: false })); m.castShadow = m.receiveShadow = false; return m; });

  /* the bench, and the toolbar that both are building */
  thing('bench'); shade(5.6, 2.4, scene, .058, .42); thing('duck', -1.98, .61, -.3, .5, scene, 1.35);
  const rail = thing('tray', 0, .75, .2); rail.rotation.x = .56;
  const label = (text, w, look) => new THREE.MeshBasicMaterial({ transparent: true, map: drawn(w, .46, (g, W, H) => { g.fillStyle = look; g.strokeStyle = look; g.font = `600 ${H * .3}px "Schibsted Grotesk"`; g.textBaseline = 'middle'; g.textAlign = 'center'; text(g, W, H); }, 360) });
  const key = (name, w, face, parent = rail) => { const k = group(0, 0, 0, 0, parent); k.body = part(models[name][0], k, stuff.gloss2.clone()); const top = put(new THREE.PlaneGeometry(w, .46), face, 0, .1, 0, k); top.rotation.x = -PI / 2; top.castShadow = top.receiveShadow = false; return k; };
  const dm = label((g, W, H) => g.fillText('Dark mode', W / 2, H * .52), 1.14, '#f3f6f6');
  const refresh = key('refresh', 1.02, label((g, W, H) => g.fillText('Refresh', W / 2, H * .52), 1.02, '#1d2c31')), theme = key('theme', 1.14, dm), copy = key('theme', 1.14, dm, scene);
  const search = key('search', 1.3, label((g, W, H) => { g.textAlign = 'left'; g.globalAlpha = .62; g.fillText('Search', W * .3, H * .52); g.globalAlpha = 1; g.lineWidth = H * .05; g.beginPath(); g.arc(W * .165, H * .47, H * .11, 0, 7); g.moveTo(W * .195, H * .56); g.lineTo(W * .222, H * .66); g.stroke(); }, 1.3, '#1d2c31'));
  refresh.position.set(.03, .16, 0); theme.position.set(1.22, .16, 0);
  const ring = put(box(1.26, .3, .62, .1), new THREE.MeshBasicMaterial({ color: '#ffb224', transparent: true, opacity: 0, toneMapped: false, side: THREE.BackSide, depthWrite: false }), 1.22, .16, 0, rail); ring.castShadow = ring.receiveShadow = false;
  const warn = new THREE.PointLight('#ffa51f', 0, 5); warn.position.set(1.22, 1.75, .6); scene.add(warn);

  /* who moves: joints from the sculpture (x is one side, the other mirrors it) */
  const HUMAN = { neck: V(0, .86, 0), hip: V(.09, .4, 0), arm: [V(.155, .715, 0), V(.285, .575, .012), V(.352, .479, .033)], palm: .07, eyes: 1.108 }, ROBOT = { neck: V(0, .58, 0), hip: V(.09, .3, 0), arm: [V(.17, .47, 0), V(.275, .4, 0), V(.335, .3, .03)], palm: .06, eyes: .815 }, RELAY = { neck: V(0, 0, 0), hip: V(.29, .1, 0), arm: [V(.41, .72, .04), V(.53, .6, .06), V(.56, .44, .13)], palm: .06, eyes: .925 };
  const actor = (name, J, scale) => {
    const g = group(); g.scale.setScalar(scale); const bones = {}, bone = (n, p, parent) => { const b = new THREE.Bone(); b.position.copy(p); if (parent) b.position.sub(parent.home); b.home = p.clone(); (parent ?? g).add(b); return (bones[n] = b); };
    const flip = (p, s) => V(p.x * s, p.y, p.z), body = bone('body', V(0, J.hip.y, 0)), head = bone('head', J.neck, body), arms = [], legs = [];
    for (const [s, n] of [[-1, 'R'], [1, 'L']]) { const [a, b, c] = J.arm.map((p) => flip(p, s)), up = bone('up' + n, a, body), low = bone('low' + n, b, up), hand = bone('hand' + n, c, low); arms.push({ s, up, low, hand, a, b, c, l1: a.distanceTo(b), l2: b.distanceTo(c) + J.palm, d1: b.clone().sub(a).normalize(), d2: c.clone().sub(b).normalize() }); legs.push(bone('leg' + n, flip(J.hip, s))); }
    const list = Object.values(bones), order = Object.keys(bones), skeleton = new THREE.Skeleton(list, list.map((b) => new THREE.Matrix4().makeTranslation(-b.home.x, -b.home.y, -b.home.z))), face = {}, eyes = group(0, J.eyes - J.neck.y, 0, 0, head);
    for (const p of models[name]) {
      const kind = p.bone.split('.')[0], side = p.bone.endsWith('.L') ? 'L' : 'R';
      const soft = kind === 'arm' || kind === 'legs' || (kind === 'body' && p.kind === 'cloth' && J === HUMAN); // sleeves, hoses and trousers bend; the rest moves whole
      if (soft) {
        const q = p.geometry.attributes.position, n = q.count, index = new Uint8Array(n * 4), weight = new Float32Array(n * 4), v = V(), id = (b) => order.indexOf(b);
        for (let i = 0; i < n; i++) {
          v.fromBufferAttribute(q, i); const S = v.x > 0 ? 'L' : 'R', arm = arms[v.x > 0 ? 1 : 0]; let set;
          if (kind === 'legs') { const l = smooth(clamp((J.hip.y + .02 - v.y) / .13)); set = [['body', 1 - l], ['leg' + S, l]]; }
          else { const t1 = v.clone().sub(arm.a).dot(arm.d1) / arm.l1, t2 = v.clone().sub(arm.b).dot(arm.d2) / arm.b.distanceTo(arm.c), out = kind === 'arm' ? 1 : ramp(abs(v.x), .13, .215) * ramp(t1, -.15, .35) * (abs(v.x) < .2 && v.y < .6 ? 0 : 1), low = ramp(t2, -.45, .45) * out, hand = ramp(t2, .55, 1.0) * out; set = [['body', 1 - out], ['up' + S, out - low], ['low' + S, low - hand], ['hand' + S, hand]]; }
          set.forEach(([b, w], k) => { index[i * 4 + k] = id(b); weight[i * 4 + k] = w; });
        }
        p.geometry.setAttribute('skinIndex', new THREE.BufferAttribute(index, 4)); p.geometry.setAttribute('skinWeight', new THREE.BufferAttribute(weight, 4));
        const m = new THREE.SkinnedMesh(p.geometry, stuff[p.kind]); m.castShadow = m.receiveShadow = true; m.frustumCulled = false; g.add(m); m.bind(skeleton, new THREE.Matrix4()); continue;
      }
      const eye = /eye$/.test(p.part), home = kind === 'hand' ? bones['hand' + side] : kind === 'foot' ? bones['leg' + side] : kind === 'head' ? head : body, m = part(p, eye ? eyes : home, p.kind === 'glow' && J !== HUMAN ? stuff.glow.clone() : undefined);
      m.position.copy(eye ? V(0, -J.eyes, 0) : home.home.clone().negate()); if (p.part) (face[p.part] ??= []).push(m);
    }
    return { g, J, scale, body, head, arms, legs, eyes, face, shadow: shade(.95 * scale, .8 * scale, scene, .036), mood: '' };
  };
  /** A face: the eyes and the mouth that go with a mood. */
  const mood = (who, m) => { if (who.mood === m) return; who.mood = m; const eye = { joy: 'joyeye', oh: 'oheye', sleep: 'sleepeye' }[m], show = { smile: m === '', joy: m === 'joy', oh: m === 'oh', eye: !who.face[eye], joyeye: eye === 'joyeye', oheye: eye === 'oheye', sleepeye: eye === 'sleepeye' }; for (const [k, list] of Object.entries(who.face)) if (k in show) for (const x of list) x.visible = show[k]; };
  const tmp = V(), aim = V(), pole = V(), el = V(), qa = new THREE.Quaternion(), qb = new THREE.Quaternion(), inv = new THREE.Matrix4();
  /** Two bones reach for a point in the world; like rubber, they stretch a little when it is far. */
  const reach = (who, arm, goal, bend = 1) => {
    who.body.updateWorldMatrix(true, false); aim.copy(goal).applyMatrix4(inv.copy(who.body.matrixWorld).invert()).add(who.body.home).sub(arm.a); const { l1, l2 } = arm; let d = max(.06, aim.length()); const s = clamp(d / (l1 + l2), 1, 1.5); d = min(d, (l1 + l2) * s * .9995); aim.setLength(d);
    const a = l1 * s, c = l2 * s, x = (a * a - c * c + d * d) / (2 * d), h = Math.sqrt(max(0, a * a - x * x)); pole.set(arm.s * 1, -.75, -.45); pole.addScaledVector(aim, -pole.dot(aim) / (d * d)).normalize(); el.copy(aim).multiplyScalar(x / d).addScaledVector(pole, h * bend);
    qa.setFromUnitVectors(arm.d1, tmp.copy(el).normalize()); qb.setFromUnitVectors(arm.d2, tmp.copy(aim).sub(el).normalize()); arm.up.quaternion.copy(qa); arm.low.quaternion.copy(qa).invert().multiply(qb); arm.low.position.copy(arm.b).sub(arm.a).multiplyScalar(s); arm.hand.position.copy(arm.c).sub(arm.b).multiplyScalar(s);
  };
  const jonas = actor('jonas', HUMAN, 1.12), maya = actor('maya', HUMAN, 1.12), ade = actor('ade', HUMAN, 1.12), lena = actor('lena', HUMAN, 1.12), tom = actor('tom', HUMAN, 1.12), agent = actor('robot', ROBOT, 1.32), relay = actor('relay', RELAY, 1.12), all = [jonas, maya, ade, lena, tom, agent, relay];
  for (const a of all) mood(a, 'none'), mood(a, '');
  relay.g.position.set(HUB[0], .03, HUB[1]); relay.shadow.scale.setScalar(1.7);
  const cat = thing('cat', .02, 1.225, -.01, 0, relay.body); cat.position.y -= relay.body.home.y; const sign = thing('paddle', 0, 0, 0, 0, relay.arms[1].hand); sign.position.copy(relay.arms[1].d2).multiplyScalar(.07); const zs = thing('zzz', .75, 1.75, -2.1, 0, scene, 1.7); shade(1.7, 1.2, group(HUB[0], 0, HUB[1]));
  thing('mugrose', 0, 0, 0, 0, tom.arms[0].hand, 1.1).position.set(-.03, -.06, .075);

  /* the wall that comes down when main is merged */
  const board = group(1.9, 0, -4.7), cloth = new THREE.CanvasTexture(Object.assign(document.createElement('canvas'), { width: 1400, height: 800 })); cloth.colorSpace = THREE.SRGBColorSpace; cloth.anisotropy = 8;
  const sheet = put(new THREE.PlaneGeometry(4.2, 2.4), new THREE.MeshStandardMaterial({ map: cloth, roughness: .9, emissiveMap: cloth, emissive: '#fff', emissiveIntensity: .35 }), 0, 0, 0, board); put(box(4.4, .13, .13, .05), petrol, 0, 5.02, 0, board); const hem = put(box(4.3, .06, .06, .02), petrol, 0, 0, .01, board);
  let painted = -1;
  const paint = (p) => { // a git graph: main in the middle, her branch above, his below
    if (abs(p - painted) < .004) return; painted = p; const c = cloth.image, g = c.getContext('2d'), X = (v) => 110 + v * 1180; g.fillStyle = '#f7f9f8'; g.fillRect(0, 0, 1400, 800); g.lineCap = 'round'; g.lineJoin = 'round';
    const path = (color, pts) => { g.save(); g.beginPath(); g.rect(0, 0, X(clamp(p)) + 1, 800); g.clip(); g.strokeStyle = color; g.lineWidth = 26; g.beginPath(); g.moveTo(X(pts[0][0]), pts[0][1]); for (let i = 1; i < pts.length; i++) { const [x0, y0] = pts[i - 1], [x1, y1] = pts[i], m = (x0 + x1) / 2; y0 === y1 ? g.lineTo(X(x1), y1) : g.bezierCurveTo(X(m), y0, X(m), y1, X(x1), y1); } g.stroke(); g.restore(); };
    path('#c4476f', [[.1, 400], [.24, 210], [.42, 210], [.56, 400]]); path('#2f79b8', [[.16, 400], [.3, 590], [.8, 590], [.94, 400]]); path('#ffb224', [[.58, 400], [.72, 590]]); path('#24343a', [[0, 400], [1, 400]]);
    for (const [x, y, color] of [[.33, 210, '#c4476f'], [.42, 590, '#2f79b8'], [.56, 400, '#24343a'], [.72, 590, '#ffb224'], [.94, 400, '#24343a']]) if (p > x) { g.fillStyle = '#f7f9f8'; g.strokeStyle = color; g.lineWidth = 14; g.beginPath(); g.arc(X(x), y, 27, 0, 7); g.fill(); g.stroke(); }
    cloth.needsUpdate = true;
  };

  /* the story, one value per beat. 0 opening, 1 prompt, 2 edit, 3 stop, 4 new edit, 5 merge, 6 before an edit, 7 same line, 8 branch merged, 9 away */
  const A = { x: [-2.75, -1.15, .3, -.45, -1.15, -.95, -1.05, -3.2, 2.45, -3.2], z: [-.55, -1.02, -.98, -1.1, -1.0, -1.0, -1.0, -.55, -2.6, -.55], r: [.35, -.35, .12, .55, .05, .15, .3, -.75, .1, -.6] }; // the agent
  const J = { x: [-4.5, -2.25, -2.1, -2.0, -2.1, -2.0, -2.15, -4.5, 1.6, -4.5], z: [-1.75, -1.02, -1.02, -1.02, -1.02, -1.0, -1.02, -1.75, -2.75, -1.75], r: [.42, .5, .5, .45, .5, .25, .5, .42, 1.95, .42] };
  const M = { x: [4.95, 1.65, 1.78, 1.7, 1.6, 1.3, 1.6, 4.95, 3.6, 9.5], z: [-1.75, -1.0, -1.0, -1.02, -1.0, -1.0, -1.0, -1.75, -2.75, 1.6], r: [-.42, -.15, -.2, -.45, -.3, -.2, -.3, -.42, -1.95, PI * .55] };
  const S = [[-1.5, .8, -.7, 0], [-1.08, .84, -.7, 0], [.62, .98, -.42, 0], [-.36, .92, -.78, .1], [-1.21, .16, 0, 0], [-1.21, .16, 0, 0], [-1.21, .16, 0, 0], [-1.21, .16, 0, 0], [-1.21, .16, 0, 0], [-1.21, .16, 0, 0]]; // the search box, on the rail
  const stopped = [0, 0, 0, 1, 0, 0, 1, 0, 0, 0], linked = [0, 0, 0, 1, 1, 1, 1, 1, 1, 0], down = [0, 0, 0, 0, 0, 0, 0, 0, 1, 0], cheer = [0, 0, 0, 0, 0, 1, 0, 0, 0, 0];
  const hour = [9.2, 9.6, 10, 10.4, 11, 12, 14, 15.5, 17, 20.6];
  const light = { sun: [[-9, 7, 6.5], [-9, 7.4, 6.2], [-8.6, 7.8, 6], [-8.4, 8, 6], [-8, 8.4, 6], [-7, 9, 6.5], [-3, 10, 7.5], [5, 9.5, 8], [9, 7, 8], [10, 5, 8]], color: [[1, .9, .76], [1, .92, .8], [1, .94, .84], [1, .95, .86], [1, .96, .9], [1, .97, .92], [1, .97, .93], [1, .94, .85], [1, .82, .62], [.45, .6, .9]], power: [2.8, 2.8, 2.7, 2.3, 2.7, 2.9, 2.8, 2.6, 2.3, .3], sky: [.95, .95, .95, .85, .95, 1.05, 1, .95, .75, .95], env: [.5, .5, .5, .46, .5, .54, .52, .5, .4, .07], lamp: [0, 0, 0, 0, 0, 0, 0, 0, .5, 1], back: [[.67, .74, .75], [.67, .74, .75], [.67, .74, .75], [.66, .73, .74], [.67, .74, .75], [.69, .76, .77], [.68, .75, .76], [.67, .73, .73], [.6, .62, .62], [.05, .08, .12]] };
  /* where the camera stands, what it looks at, how far the picture moves right and down (parts of the screen), and how wide it must see */
  const view = [
    { p: [0, 3.9, 15.5], l: [0, 1.0, -1.5], s: [0, .2], w: 11.6 }, { p: [-1.6, 3.5, 11], l: [-.45, 1.0, -.4], s: [0, .235], w: 6.0 }, { p: [.4, 3.4, 10], l: [.0, 1.02, -.4], s: [0, .235], w: 5.7 }, { p: [1.2, 3.5, 10], l: [.15, 1.08, -.6], s: [0, .235], w: 5.7 }, { p: [-.8, 3.4, 10], l: [-.15, 1.02, -.4], s: [0, .235], w: 5.7 },
    { p: [0, 3.5, 11.5], l: [0, 1.04, -.5], s: [0, .235], w: 6.2 }, { p: [-3.2, 5.4, 11.5], l: [0, .6, -1.5], s: [.17, .03], w: 7.2 }, { p: [-1.6, 3.0, 8.6], l: [-3.7, .95, -1.1], s: [.2, .05], w: 4.6 }, { p: [.6, 2.8, 10], l: [1.7, 1.9, -4], s: [.18, .02], w: 6.6 }, { p: [-1, 5.4, 19], l: [0, .9, -1.6], s: [.215, .1], w: 17.5 }];

  /* the page: which beat is on screen */
  const root = document.documentElement, steps = [...document.querySelectorAll('.steps input')], track = document.querySelector('.scene'), cases = [...document.querySelectorAll('.case')], after = document.getElementById('numbers');
  const tags = [['Jonas', jonas, '#2465a0', .62], ['Maya', maya, '#a93359', .78], ["Jonas's agent", agent, '#2465a0', .62]].map(([name, who, color, up]) => { const e = Object.assign(document.createElement('span'), { className: 'tag', textContent: name }); e.style.setProperty('--who', color); document.getElementById('tags').append(e); return { e, who, up }; });
  /* the rhythm of the session, in screens of scrolling: [where, which beat]. Quick from one beat to the next, slow while the agent is about to put its block down, long at the stop */
  const rhythm = [[0, 1], [.2, 1], [.65, 2], [.95, 2], [1.2, 2.5], [1.75, 3], [2.65, 3], [3.05, 4], [3.35, 4], [3.75, 5], [4.45, 5]];
  let stops = [], path = [], waits = [], W = 1, H = 1, words = 0;
  const measure = () => {
    W = innerWidth; H = canvas.clientHeight || innerHeight; renderer.setSize(W, H, false); camera.aspect = W / H;
    for (const { e } of tags) e.size = e.offsetWidth + 14;
    words = max(...[...document.querySelectorAll('.opening *')].map((e) => e.getBoundingClientRect().bottom)) + scrollY; // where the opening's text ends
    const top = (e) => e.getBoundingClientRect().top + scrollY, t = top(track), room = track.offsetHeight - H;
    path = [[0, 0], ...rhythm.map(([y, b]) => [t + y / 4.45 * room, b])]; cases.forEach((c, i) => { const mid = top(c) + c.offsetHeight / 2 - H / 2; path.push([mid - H * .16, i + 6], [mid + H * .16, i + 6]); });
    waits = Array.from({ length: cases.length + 6 }, (_, i) => { const at = path.filter((p) => p[1] === i); return [at[0][0], at.at(-1)[0]]; }); stops = waits.map(([from, to], i) => (i ? (from + to) / 2 : 0));
  };
  /** The value at x on a line through points: from their first number to their second, or back. */
  const along = (x, from = 0, to = 1) => { let i = 1; while (i < path.length - 1 && x > path[i][from]) i++; const p = path[i - 1], q = path[i]; return mix(p[to], q[to], clamp((x - p[from]) / (q[from] - p[from] || 1))); };
  for (const [i, s] of steps.entries()) s.addEventListener('change', () => scrollTo({ top: stops[i + 1], behavior: calm ? 'auto' : 'smooth' }));
  addEventListener('resize', measure); new ResizeObserver(measure).observe(document.body); measure();

  const v = V(), rest = V(), target = V(), col = new THREE.Color(), amberOn = new THREE.Color('#ffb224'), amberOff = new THREE.Color('#b9822b');
  let b = 0, y = 0, speed = 0, shown = -1, last = 0;
  const wave = (t, speed, phase = 0) => calm ? 0 : sin(t * speed + phase);
  /** Walks to where the beat wants them: steps under the feet, a sway in the body, and eyes that blink. */
  const place = (who, K, b, t, seed) => {
    const i = floor(b), f = b - i, x = at(K.x, b), z = at(K.z, b), far = hypot((K.x[i + 1] ?? x) - K.x[i], (K.z[i + 1] ?? z) - K.z[i]), pace = far > .08 ? min(1, 5 * f * (1 - f)) * min(1, far) : 0, step = smooth(f) * max(2, Math.round(far / .34)) * PI, joy = at(cheer, b), hop = joy * (calm ? 0 : max(0, sin(t * 6.2 + seed)) * .16);
    const breath = wave(t, 2.1, seed) * .008; let turn = at(K.r, b); if (pace > .1) turn = mix(turn, atan2(K.x[i + 1] - K.x[i], K.z[i + 1] - K.z[i]), min(.75, pace) * (far > 1 ? 1 : .35));
    who.g.position.set(x, .03 + hop + abs(sin(step)) * .035 * pace, z); who.g.rotation.y = turn; who.legs.forEach((l, k) => (l.rotation.x = sin(step + k * PI) * .62 * pace));
    who.body.rotation.set(.07 * pace, 0, cos(step) * .05 * pace + wave(t, 1.05, seed) * .012); who.body.scale.set(1 - breath * .5, 1 + breath, 1 - breath * .5); who.head.rotation.set(0, 0, -cos(step) * .06 * pace);
    who.shadow.position.set(x, .036, z); who.shadow.material.opacity = 1 - hop * 3; const blink = calm ? 1 : 1 - .92 * max(0, 1 - abs((t + seed * 1.7) % 3.7 - .1) / .09); who.eyes.scale.y = blink; who.pace = pace; who.step = step; return joy;
  };
  const local = (g, x, y, z) => g.localToWorld(v.set(x, y, z));
  /** Both arms: at rest, then drawn towards each goal by how much it counts; a goal is a place for each side. */
  const hands = (who, ...goals) => who.arms.forEach((arm, k) => { local(who.g, arm.s * (who.J === ROBOT ? .33 : .34), who.J === ROBOT ? .26 : .43, .1 + sin(who.step + k * PI + PI) * .2 * who.pace); rest.copy(v); for (const [much, goal] of goals) if (much > 0) { goal(arm.s, k); rest.lerp(v, much); } reach(who, arm, rest); });
  const look = (who, x, y, z, much = 1) => { who.head.parent.updateWorldMatrix(true, false); v.set(x, y, z).applyMatrix4(inv.copy(who.head.parent.matrixWorld).invert()).add(who.body.home).sub(who.head.home); who.head.rotation.y = clamp(atan2(v.x, v.z), -.75, .75) * much; who.head.rotation.x = clamp(-atan2(v.y - .28, hypot(v.x, v.z)), -.35, .45) * much; };

  function frame(now) {
    const t = now / 1000, dt = clamp(t - last, 0, .05); last = t;
    if (after.getBoundingClientRect().top < -40 && !document.hidden && shown > 0) return; // the office is out of sight
    pace = mix(pace, dt, .04); if (pace > .04 && ratio > .8) { renderer.setPixelRatio(ratio -= .3); pace = 0; } // under 25 pictures a second: fewer pixels
    if (calm || shown < 0) y = scrollY; else { const far = y - scrollY, pull = (speed + 11 * far) * dt, fade = exp(-11 * dt); y = scrollY + (far + pull) * fade; speed = (speed - 11 * pull) * fade; } // a soft spring that never swings past the page
    b = along(y); shown = 1;
    if (steps.length) { const s = clamp(Math.round(b), 1, 5) - 1; if (!steps[s].checked) steps[s].checked = true; steps.forEach((e, i) => { const from = i ? along(i + .5, 1, 0) : waits[1][0], to = i < 4 ? along(i + 1.5, 1, 0) : waits[5][1]; e.parentNode.style.setProperty('--gone', clamp((y - from) / (to - from)).toFixed(4)); }); }
    root.dataset.beat = Math.round(b);

    /* the day */
    v.set(...at(light.sun, b)); sun.position.copy(v).multiplyScalar(1.5); sun.color.setRGB(...at(light.color, b)); sun.intensity = at(light.power, b); sky.intensity = at(light.sky, b); sky.color.set('#e6f1f4').lerp(col.set('#3d74dc'), at(light.lamp, b)); scene.environmentIntensity = at(light.env, b);
    scene.background.setRGB(...at(light.back, b)); scene.fog.color.copy(scene.background);
    const h = at(hour, b); hours.rotation.z = -h / 12 * PI * 2; minutes.rotation.z = -(h % 1) * PI * 2;
    const eve = at(light.lamp, b), gone = clamp((b - 8.3) / .5); lamps.forEach((l, i) => (l.intensity = eve * (i === 1 ? 1 - gone : 1) * 8));

    /* the toolbar */
    const [sx, sy, sz, tilt] = at(S, b), stop = at(stopped, b), alive = calm ? 1 : .82 + sin(t * 4.5) * .18;
    search.position.set(sx, sy + (sy > .5 ? wave(t, 2.2) * .02 : 0), sz); search.rotation.z = tilt; search.visible = b > .35; search.scale.setScalar(clamp((b - .35) / .3, .001)); rail.updateWorldMatrix(true, true);
    theme.body.material.emissiveIntensity = stop * .06 * alive; ring.material.opacity = stop * .95 * alive; ring.scale.setScalar(1 + stop * (1 - alive) * .1); warn.intensity = stop * 3 * alive;

    /* the line: from her, through the relay, to him */
    const link = at(linked, b), off = clamp((b - 8.2) / .5); live.forEach((m, i) => { const n = m.geometry.index.count, p = clamp(link * 2 - i); m.geometry.setDrawRange(0, floor(p * 160) * (n / 160)); m.material.color.lerpColors(amberOff, amberOn, max(stop, .3) * alive); });

    /* the relay: it says stop, it is glad when they merge, it sleeps when it is down */
    const joy = at(cheer, b), asleep = off > .5, nod = wave(t, 1.4) * .012; mood(relay, asleep ? 'sleep' : stop > .5 ? 'oh' : joy > .5 ? 'joy' : '');
    relay.body.rotation.set(off * .07 + nod * off, 0, stop * wave(t, 9) * .012); relay.body.scale.set(1 + stop * .02, 1 + (calm ? 0 : sin(t * 1.7) * .006) + joy * max(0, wave(t, 6.2)) * .05, 1); relay.eyes.scale.y = asleep || calm ? 1 : 1 - .9 * max(0, 1 - abs(t % 4.3 - .1) / .09); relay.g.updateWorldMatrix(true, true);
    for (let i = 0; i < 3; i++) relay.face['led' + i][0].material.color.setScalar(asleep ? .12 : calm || sin(t * 3 + i * 1.7) > -.2 ? 1 : .35);
    relay.arms.forEach((arm, k) => { local(relay.g, arm.s * .6, .42, .16); rest.copy(v); if (k) { local(relay.g, .66, 1.16 + wave(t, 5) * .02, .2); rest.lerp(v, stop); } local(relay.g, arm.s * .68, 1.35, .15); rest.lerp(v, joy); if (k === 0) { local(relay.g, -.62, .62, .34); rest.lerp(v, stop); } reach(relay, arm, rest); });
    relay.arms[1].hand.updateWorldMatrix(true, false); sign.visible = stop > .02; sign.quaternion.copy(relay.arms[1].hand.getWorldQuaternion(qa).invert()).multiply(relay.g.getWorldQuaternion(qb)).multiply(qa.setFromAxisAngle(pole.set(0, 0, 1), -.12 + wave(t, 5) * .05)); sign.scale.setScalar(max(.001, stop) * 1.05);
    cat.scale.set(1, 1 + wave(t, 1.6) * .025, 1); zs.visible = asleep; zs.children.forEach((z, i) => { const p = calm ? .6 : (t * .33 + i / 3) % 1; z.position.set(p * .1, p * .28, 0); z.scale.setScalar(sin(p * PI) ** .5); });

    /* the people, and the agent */
    const jJ = place(jonas, J, b, t, 0), jM = place(maya, M, b, t, 1.3), jA = place(agent, A, b, t, 2.2);
    ade.g.position.copy(bag.localToWorld(v.set(0, .08, -.02))); ade.g.rotation.y = -.3; ade.legs.forEach((l, k) => l.rotation.set(-1.42, (k ? 1 : -1) * .22, 0)); lena.g.position.set(3.05, .03, -4.35); lena.g.rotation.y = -.12; tom.g.position.set(-4.1, .03, -3.9); tom.g.rotation.y = .4;
    for (const [w, s] of [[ade, 3], [lena, 4.1], [tom, 5.3]]) { w.pace = 0; w.step = 0; w.body.scale.y = 1 + wave(t, 2, s) * .008; w.head.rotation.set(.1 + wave(t, .9, s) * .03, wave(t, .5, s) * .12, 0); w.eyes.scale.y = calm ? 1 : 1 - .92 * max(0, 1 - abs((t + s) % 4.1 - .1) / .09); w.shadow.position.set(w.g.position.x, .036, w.g.position.z); w.g.updateWorldMatrix(true, true); }
    ade.body.rotation.set(-.12, 0, wave(t, 4.2) * .035); ade.head.rotation.x = .16 + wave(t, 8.4) * .03; // the music in the headphones
    const typing = (d, z, n) => (s, k) => local(d, s * .13, TOP + .07 + (calm ? 0 : max(0, sin(t * 11 + k * 2 + n)) * .03), z);
    hands(ade, [1, (s, k) => local(bag, s * .1, .63 + (calm ? 0 : max(0, sin(t * 10 + k * 2)) * .025), .24)]); hands(lena, [1, typing(deskL, -.1, 1)]); hands(tom, [1, (s) => s < 0 ? local(tom.g, -.17, .86 + wave(t, .7) * .03, .3) : local(tom.g, .3, .46, .12)]);

    const atDesk = (K) => clamp(1 - hypot(at(K.x, b) - K.x[0], at(K.z, b) - K.z[0]) / .5), dJ = atDesk(J), dM = atDesk(M), holds = ramp(b, .5, .8) * (1 - ramp(b, 3.75, 3.95)), hello = 1 - ramp(b, .15, .5);
    jonas.g.updateWorldMatrix(true, true); maya.g.updateWorldMatrix(true, true); agent.g.updateWorldMatrix(true, true);
    const asks = ramp(b, .7, 1) * (1 - ramp(b, 5.6, 6)) * (1 - jJ), a = clamp((b - 6.25) / .72), fly = smooth(a), catches = ramp(b, 6.3, 6.7) * (1 - ramp(b, 7.6, 8)), points = ramp(b, 7.7, 8) * (1 - ramp(b, 8.2, 8.5)), works = ramp(b, .6, .9) * (1 - ramp(b, 6.2, 6.6)) * (1 - jM);
    const up = (who, much) => [much, (s) => local(who.g, s * .4, who === agent ? 1.0 : 1.2, .1)];
    hands(jonas, [asks * (1 - stop), (s) => s > 0 ? local(jonas.g, .28, .78 + wave(t, 1.8) * .03, .4) : local(jonas.g, -.27, .5, .1)], [asks * stop, (s) => local(jonas.g, s * .3, .98, .24)], [dJ, typing(deskJ, -.1, 0)], [points, (s) => s < 0 ? local(jonas.g, -.25, 1.1, .3) : local(jonas.g, .32, .45, .1)], up(jonas, jJ));
    hands(maya, [works, (s, k) => local(theme, -s * .36, .16, -.2 + wave(t, 3, k * 2) * .03)], [dM, typing(deskM, -.1, 2)], [points, (s) => s > 0 ? local(maya.g, .25, 1.1, .3) : local(maya.g, -.32, .45, .1)], up(maya, jM));
    hands(agent, [hello, (s) => s < 0 ? local(agent.g, -.42 + wave(t, 7) * .06, .82, .14) : local(agent.g, .33, .27, .1)], [holds, (s) => local(search, s * .55, -.02, -.02)], [catches, (s) => local(copy, s * .4, -.06, -.1)], up(agent, jA));

    /* where they look, and how they feel about it */
    search.getWorldPosition(target); const T = target.clone();
    look(jonas, mix(0, T.x, asks), mix(1.4, T.y, asks), mix(12, T.z, asks), (1 - dJ * .75) * (1 - jJ)); look(maya, ...(stop > .5 ? [agent.g.position.x, 1.1, -1] : [1.3, .9, .4]), (1 - dM * .75) * (1 - jM) * (b > 7.6 ? 0 : 1)); look(agent, ...(stop > .3 ? [HUB[0], 1.6, HUB[1] + 1.6] : hello > .3 ? [0, 2.4, 12] : [T.x, T.y, T.z + .6]), (b > 5.5 ? .3 : .8) * (1 - jA));
    if (dJ > .5) jonas.head.rotation.x += .12; if (dM > .5) maya.head.rotation.x += .12;
    mood(jonas, jJ > .5 ? 'joy' : stop > .5 ? 'oh' : ''); mood(maya, jM > .5 ? 'joy' : stop > .5 && b < 5 ? 'oh' : ''); mood(agent, jA > .5 || hello > .6 || catches > .8 ? 'joy' : stop > .5 ? 'oh' : ''); mood(tom, jJ > .5 ? 'joy' : ''); mood(lena, jJ > .5 ? 'joy' : '');

    /* coop adopt: a copy of her piece crosses the room to the agent, by his desk */
    copy.visible = a > .02 && b < 8; deskM.localToWorld(v.set(0, 1.15, .3)); local(agent.g, 0, .5, .42); rest.copy(v); theme.getWorldPosition(target); copy.position.set(mix(target.x, rest.x, fly), mix(target.y, rest.y, fly) + sin(fly * PI) * 1.4, mix(target.z, rest.z, fly)); copy.rotation.set(mix(.56, .75, fly), mix(0, agent.g.rotation.y, fly), 0, 'YXZ'); copy.scale.setScalar((1 - fly * .35) * (1 - ramp(b, 7.6, 7.95) * .99));

    /* the wall */
    const roll = at(down, b); sheet.scale.y = max(.001, roll); sheet.position.y = 5 - 1.2 * roll; hem.position.y = 5 - 2.4 * roll; board.visible = roll > .01; if (board.visible) { cloth.repeat.set(1, roll); paint(clamp((b - 7.5) / .45)); }

    /* the camera */
    const i = floor(b), j = min(i + 1, view.length - 1), f = smooth(b - i), P = view[i], Q = view[j], tall = W / H < 1;
    const near = (k) => (calm || !k ? 0 : smooth(clamp((y - waits[k][0] + H * .25) / (waits[k][1] - waits[k][0] + H * .5)))), push = mix(near(i) * (i === 3 ? 1 : .55), near(j) * (j === 3 ? 1 : .55), f); // while a beat holds, the camera still moves in, slowly
    camera.position.set(...P.p.map((q, k) => mix(q, Q.p[k], f))); target.set(...P.l.map((q, k) => mix(q, Q.l[k], f))); camera.position.x += wave(t, .23) * .07 + (push - .4) * .7; camera.position.y += wave(t, .31) * .04;
    const wide = mix(P.w, Q.w, f) * (1 - push * .07) * (tall ? at([.96, .66, .7, .7, .66, .66, .66, .66, .84, .66], b) : 1 + clamp((860 - H) / 400, 0, .5)), dist = camera.position.distanceTo(target); // as much room as the beat needs, on any screen
    camera.fov = max(24, 2 * Math.atan(wide / 2 / dist / camera.aspect) * 180 / PI); if (!tall) camera.fov = clamp(camera.fov, 20, 34);
    const sX = tall ? 0 : mix(P.s[0], Q.s[0], f), sY = tall ? at([.33, .14, .14, .14, .14, .14, -.2, -.2, -.2, -.2], b) : mix(P.s[1], Q.s[1], f); camera.lookAt(target); camera.updateMatrixWorld();
    const frameAt = (y) => { camera.setViewOffset(W, H, -sX * W, -y * H, W, H); camera.updateProjectionMatrix(); }; frameAt(sY);
    if (b < 1) { const over = (x, y, z) => (1 - v.set(x, y, z).project(camera).y) / 2, leaves = min(over(-6.4, 2.15, -3.7), W > 699 && W < 1280 ? 1 : over(4.55, 2.58, -5.1)); frameAt(sY + clamp(words / H + .012 - leaves, 0, .09) * (1 - f)); } // the plants and the clock stay under the text

    renderer.render(scene, camera);
    for (const { e, who, up } of tags) { who.head.getWorldPosition(v); v.y += up * who.scale + (who === agent ? .06 + ramp(b, .9, 1.4) * (1 - ramp(b, 3.6, 3.9)) * .36 : 0); v.project(camera); e.style.opacity = abs(v.x) > 1.02 || abs(v.y) > 1.02 || (W < 700 && who === agent && (b < .6 || b > 8.4)) ? 0 : 1; // on a phone the two blue names would lie on each other
      e.style.transform = `translate(${min((v.x + 1) / 2 * W, W - e.size).toFixed(1)}px, ${((1 - v.y) / 2 * H).toFixed(1)}px)`; }
  }
  renderer.setAnimationLoop(frame); root.classList.add('office-ready');
  globalThis.office = { stops: () => stops, info: renderer.info, frame, hold: () => renderer.setAnimationLoop(null) };
}
