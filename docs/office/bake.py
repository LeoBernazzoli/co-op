"""Sculpts one group of models, thins it, bakes soft occlusion into its colours and writes <out>/<group>.bin for the page.
The file, gzipped: the length of a JSON list, the list, then for each mesh its positions (uint16 in its box), normals (octahedral int8), colours (sRGB uint8) and triangles, all as differences, low bytes before high bytes."""
import sys, json, gzip, struct, time
import numpy as np
from people import *
import people, things
from things import *

PROPS = {'desk': lambda: desk(.74), 'monitor': lambda: monitor(.77), 'keyboard': lambda: keyboard(.77), 'laptop': laptop, 'lamp': lambda: desk_lamp((0, 0, 0)), 'mugrose': lambda: mug((0, 0, 0), '#d2577e'), 'mugblue': lambda: mug((0, 0, 0), '#3a7cb8'), 'mugpale': lambda: mug((0, 0, 0), '#f1efe8'), 'duck': lambda: duck((0, 0, 0)), 'broad': lambda: plant((0, 0, 0), 1, 1), 'slim': lambda: plant((0, 0, 0), 1, 5, 'slim'), 'bench': bench, 'tray': tray, 'refresh': lambda: key(1.02, '#f7f5ef'), 'theme': lambda: key(1.14, '#2f3f47'), 'search': lambda: key(1.3, '#f7f5ef'), 'clock': clock, 'rug': rug, 'shelf': shelf, 'beanbag': lambda: beanbag((0, 0, 0), '#4f9d86'), 'paddle': paddle, 'zzz': zzz, 'cat': cat}
GROUPS = {**{n: {n: (lambda n=n: person(n))} for n in LOOKS}, 'robot': {'robot': robot}, 'relay': {'relay': relay}, 'props': {k: PROPS[k] for k in list(PROPS)[:12]}, 'props2': {k: PROPS[k] for k in list(PROPS)[12:]}}
BUDGET = {'jonas': 30000, 'maya': 30000, 'ade': 22000, 'lena': 22000, 'tom': 20000, 'robot': 24000, 'relay': 20000, 'broad': 9000, 'slim': 9000, 'shelf': 9000, 'cat': 7000, 'keyboard': 5200, 'desk': 5000, 'bench': 5000, 'clock': 5000, 'rug': 5000}
SMALL = ('eye', 'joyeye', 'oheye', 'sleepeye')

def triangles(o): return sum(len(p.vertices) - 2 for p in o.data.polygons)

def thin(o, ratio):
    n = triangles(o); r = max(ratio, min(1, 260 / n)); src = tree(o); normals = [v.normal.copy() for v in o.data.vertices]
    if r < .97: d = o.modifiers.new('d', 'DECIMATE'); d.ratio = r; keep = {k: o[k] for k in o.keys()}; o2 = baked(o); [o2.__setitem__(k, v) for k, v in keep.items()]; o = o2
    return o

def occlusion(objs, reach):
    sc = bpy.context.scene; sc.render.engine = 'CYCLES'; p = bpy.context.preferences.addons['cycles'].preferences; p.compute_device_type = 'METAL'; p.get_devices()
    for d in p.devices: d.use = d.type == 'METAL'
    sc.cycles.device = 'GPU'; sc.cycles.samples = 48; w = sc.world or bpy.data.worlds.new('w'); sc.world = w; w.light_settings.distance = reach; sc.render.bake.target = 'VERTEX_COLORS'; sc.render.bake.margin = 0
    alone = [o for o in objs if o.get('part') and not o['part'].startswith(('led', 'smile', 'brow', 'z'))]; bpy.ops.object.select_all(action='DESELECT')
    for o in objs:
        a = o.data.color_attributes.new('AO', 'FLOAT_COLOR', 'POINT'); a.data.foreach_set('color', np.ones(len(o.data.vertices) * 4, 'f')); o.data.color_attributes.active_color = a; o.hide_render = o in alone
    todo = [o for o in objs if o not in alone and o.data.materials[0].name != 'glow']
    for o in todo: o.select_set(True)
    bpy.context.view_layer.objects.active = todo[0]; bpy.ops.object.bake(type='AO')

def arrays(o):
    me = o.data; me.calc_loop_triangles(); n = len(me.vertices); co = np.empty(n * 3, 'f'); me.vertices.foreach_get('co', co); no = np.empty(n * 3, 'f'); me.vertices.foreach_get('normal', no); c = np.empty(n * 4, 'f'); me.color_attributes['Color'].data.foreach_get('color', c); ao = np.empty(n * 4, 'f'); me.color_attributes['AO'].data.foreach_get('color', ao); tri = np.empty(len(me.loop_triangles) * 3, 'i'); me.loop_triangles.foreach_get('vertices', tri)
    co, no, c, ao = co.reshape(-1, 3), no.reshape(-1, 3), c.reshape(-1, 4)[:, :3], ao.reshape(-1, 4)[:, :1]
    yup = lambda a: np.stack([a[:, 0], a[:, 2], -a[:, 1]], 1); ao = np.clip(ao, 0, 1) ** .85; c = c * ao + c * (c ** .5) * .55 * (1 - ao) # the shade keeps the colour's warmth
    return yup(co), yup(no), c, tri

def pack(items):
    head, body = [], []
    split = lambda d: d.astype('<u2').tobytes()[0::2] + d.astype('<u2').tobytes()[1::2]
    for name, bone, part, kind, (co, no, c, tri) in items:
        used, first = np.unique(tri, return_index=True); order = used[np.argsort(first)]; where = np.empty(len(co), 'i'); where[order] = np.arange(len(order)); tri = where[tri]; co, no, c = co[order], no[order], c[order]
        lo = co.min(0); size = np.maximum(co.max(0) - lo, 1e-6); q = np.round((co - lo) / size * 65535).astype('i8'); body.append(split((np.diff(q, axis=0, prepend=0) & 65535).T.ravel()))
        l = np.abs(no).sum(1, keepdims=True) + 1e-9; o = no / l; low = o[:, 2] < 0; xy = o[:, :2].copy(); s = np.where(xy >= 0, 1, -1); xy[low] = ((1 - np.abs(o[:, 1::-1])) * s)[low]; body.append((np.diff(np.round(xy * 127).astype('i8'), axis=0, prepend=0).astype('u1')).T.tobytes())
        srgb8 = np.round(np.where(c <= .0031308, c * 12.92, 1.055 * np.clip(c, 0, 1) ** (1 / 2.4) - .055) * 255).clip(0, 255).astype('i8'); body.append(np.diff(srgb8, axis=0, prepend=0).astype('u1').T.tobytes()); body.append(split(np.diff(tri.astype('i8'), prepend=0) & 65535)); assert len(order) < 65536
        head.append([name, bone, part, kind, len(order), len(tri), *[round(float(x), 5) for x in (*lo, *size)]])
    j = json.dumps(head, separators=(',', ':')).encode(); return gzip.compress(struct.pack('<I', len(j)) + j + b''.join(body), 9)

if __name__ == '__main__':
    group, out = sys.argv[1:3]; items, t0 = [], time.time(); total = 0
    for name, make in GROUPS[group].items():
        reset(); objs = make(); n = sum(triangles(o) for o in objs); ratio = min(1, BUDGET.get(name, 3600) / n); objs = [thin(o, ratio) for o in objs]; occlusion(objs, .3 if name in LOOKS or name in ('robot', 'relay', 'desk', 'bench', 'shelf') else .16); groups = {}
        for o in objs: groups.setdefault((o.get('bone', '') + ('' if o.get('bone') not in ('hand', 'foot', 'arm') else '.L' if sum(v.co.x for v in o.data.vertices) > 0 else '.R'), o.get('part', ''), o.data.materials[0].name), []).append(arrays(o))
        for (bone, part, kind), g in groups.items():
            base = np.cumsum([0] + [len(a[0]) for a in g])[:-1]; m = (*[np.concatenate([a[i] for a in g]) for i in range(3)], np.concatenate([a[3] + b for a, b in zip(g, base)])); items.append((name, bone, part, kind, m)); total += len(m[3]) // 3
    data = pack(items); open(f'{out}/{group}.bin', 'wb').write(data); print(f'{group}: {len(items)} meshes, {total} triangles, {len(data) // 1024} KB, {time.time() - t0:.0f} s')
