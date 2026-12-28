"""Small sculpting kit on Blender's Python package: volumes fused and smoothed like clay, shells cut from a surface, tubes, and a soft studio to look at the result."""
import bpy, math, random
from mathutils import Vector, Matrix, Euler
from mathutils.bvhtree import BVHTree

def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)

def srgb(h):
    h = h.lstrip('#'); c = [int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    return [x / 12.92 if x <= .04045 else ((x + .055) / 1.055) ** 2.4 for x in c] + [1]

MATS = {'cloth': dict(rough=.85, sheen=.35), 'skin': dict(rough=.52, sss=.12), 'hair': dict(rough=.5, sheen=.15), 'gloss': dict(rough=.12, coat=1), 'plastic': dict(rough=.38, coat=.35), 'matte': dict(rough=.75), 'metal': dict(rough=.3, metal=.85), 'glow': dict(rough=.4, emit=2.2)}
def material(kind):
    m = bpy.data.materials.get(kind)
    if m: return m
    k = MATS[kind]; m = bpy.data.materials.new(kind); m.use_nodes = True; p = m.node_tree.nodes['Principled BSDF']
    p.inputs['Roughness'].default_value = k['rough']; p.inputs['Metallic'].default_value = k.get('metal', 0)
    p.inputs['Sheen Weight'].default_value = k.get('sheen', 0); p.inputs['Coat Weight'].default_value = k.get('coat', 0)
    if k.get('sss'): p.inputs['Subsurface Weight'].default_value = k['sss']; p.inputs['Subsurface Radius'].default_value = (.06, .02, .01)
    a = m.node_tree.nodes.new('ShaderNodeVertexColor'); a.layer_name = 'Color'; m.node_tree.links.new(a.outputs['Color'], p.inputs['Base Color'])
    if k.get('emit'): m.node_tree.links.new(a.outputs['Color'], p.inputs['Emission Color']); p.inputs['Emission Strength'].default_value = k['emit']
    return m

def add(name, mesh):
    o = bpy.data.objects.new(name, mesh); bpy.context.scene.collection.objects.link(o); return o

def finish(o, color, kind, bone=None):
    """One colour (or a function of the position) in the vertices, one of the shared materials, and the bone or bones that move it."""
    me = o.data; me.materials.clear(); me.materials.append(material(kind))
    for p in me.polygons: p.use_smooth = True
    at = me.color_attributes.get('Color') or me.color_attributes.new('Color', 'FLOAT_COLOR', 'POINT')
    base = None if callable(color) else srgb(color)
    for i, v in enumerate(me.vertices): at.data[i].color = base or color(v.co)
    o['bone'] = bone or ''
    return o

def baked(o):
    """The object with its modifiers applied, as a new plain mesh."""
    dg = bpy.context.evaluated_depsgraph_get(); dg.update(); me = bpy.data.meshes.new_from_object(o.evaluated_get(dg)); me.transform(o.matrix_world); n = add(o.name, me); bpy.data.objects.remove(o); return n

def ball(loc, scale, rot=(0, 0, 0), seg=48):
    import bmesh
    bm = bmesh.new(); bmesh.ops.create_uvsphere(bm, u_segments=seg, v_segments=seg // 2, radius=1); me = bpy.data.meshes.new('ball'); bm.to_mesh(me); bm.free()
    s = (scale,) * 3 if isinstance(scale, (int, float)) else scale
    me.transform(Matrix.Translation(loc) @ Euler(rot).to_matrix().to_4x4() @ Matrix.Diagonal((*s, 1))); return add('ball', me)

def tube(points, radii, seg=24, steps=14, caps=True, flat=1.0, tilt=0):
    """A round tube through the points, with a radius at each; flat below 1 makes a ribbon of it."""
    n = len(points); P = [Vector(p) for p in points]; R = list(radii) if hasattr(radii, '__len__') else [radii] * n; pts = []
    for i in range(n - 1):
        a, b, c, d = P[max(i - 1, 0)], P[i], P[i + 1], P[min(i + 2, n - 1)]
        for k in range(steps):
            t = k / steps; q = .5 * ((2 * b) + (c - a) * t + (2 * a - 5 * b + 4 * c - d) * t * t + (3 * b - a - 3 * c + d) * t ** 3); s = t * t * (3 - 2 * t); pts.append((q, R[i] + (R[i + 1] - R[i]) * s))
    pts.append((P[-1], R[-1])); closed = (P[0] - P[-1]).length < 1e-6
    verts, faces = [], []; up = None
    if caps and not closed: # round ends
        d0 = (pts[0][0] - pts[1][0]).normalized(); d1 = (pts[-1][0] - pts[-2][0]).normalized(); r0, r1 = pts[0][1], pts[-1][1]
        pts = [(pts[0][0] + d0 * r0 * math.sin(a), max(r0 * math.cos(a), 1e-4)) for a in (1.5, 1.2, .85, .45)] + pts + [(pts[-1][0] + d1 * r1 * math.sin(a), max(r1 * math.cos(a), 1e-4)) for a in (.45, .85, 1.2, 1.5)]
    m = len(pts)
    for i, (p, r) in enumerate(pts):
        t = (pts[(i + 1) % m if closed else min(i + 1, m - 1)][0] - pts[(i - 1) % m if closed else max(i - 1, 0)][0])
        if t.length < 1e-9: t = Vector((0, 0, 1))
        t.normalize()
        if up is None: up = t.orthogonal().normalized(); up = Matrix.Rotation(tilt, 3, t) @ up
        up = (up - t * up.dot(t)).normalized(); side = t.cross(up)
        for k in range(seg): a = 2 * math.pi * k / seg; verts.append(p + up * math.cos(a) * r * flat + side * math.sin(a) * r)
    for i in range(m - (0 if closed else 1)):
        for k in range(seg): a, b = i * seg + k, i * seg + (k + 1) % seg; j = (i + 1) % m; faces.append((a, b, j * seg + (k + 1) % seg, j * seg + k))
    if not closed: faces += [tuple(range(seg))[::-1], tuple((m - 1) * seg + k for k in range(seg))]
    me = bpy.data.meshes.new('tube'); me.from_pydata(verts, [], faces); me.update(); return add('tube', me)

def ring(loc, rx, ry, r, rot=(0, 0, 0), flat=1.0, wave=0, seg=12, n=64):
    """A band: an ellipse of tube; wave lifts its front."""
    M = Matrix.Translation(loc) @ Euler(rot).to_matrix().to_4x4(); verts, faces = [], []
    for i in range(n):
        a = 2 * math.pi * i / n; c = Vector((math.cos(a) * rx, math.sin(a) * ry, wave * -math.sin(a))); out = Vector((math.cos(a) / rx, math.sin(a) / ry, 0)).normalized()
        for k in range(seg): b = 2 * math.pi * k / seg; verts.append(M @ (c + out * math.cos(b) * r * flat + Vector((0, 0, 1)) * math.sin(b) * r))
    for i in range(n):
        for k in range(seg): j = (i + 1) % n; faces.append((i * seg + k, j * seg + k, j * seg + (k + 1) % seg, i * seg + (k + 1) % seg))
    me = bpy.data.meshes.new('ring'); me.from_pydata(verts, [], faces); me.update(); return add('ring', me)

def box(loc, size, bevel=.02, rot=(0, 0, 0), seg=5):
    import bmesh
    bm = bmesh.new(); bmesh.ops.create_cube(bm, size=1); me = bpy.data.meshes.new('box'); bm.to_mesh(me); bm.free(); me.transform(Matrix.Diagonal((*size, 1)))
    o = add('box', me); m = o.modifiers.new('b', 'BEVEL'); m.width = min(bevel, min(size) / 2.02); m.segments = seg; m.limit_method = 'NONE'; o.matrix_world = Matrix.Translation(loc) @ Euler(rot).to_matrix().to_4x4(); bpy.context.view_layer.update(); return baked(o)

def join(objs, name='part'):
    verts, faces, n = [], [], 0
    for o in objs:
        verts += [v.co.copy() for v in o.data.vertices]; faces += [tuple(i + n for i in p.vertices) for p in o.data.polygons]; n = len(verts)
    for o in objs: bpy.data.objects.remove(o)
    me = bpy.data.meshes.new(name); me.from_pydata(verts, [], faces); me.update(); return add(name, me)

def fuse(objs, voxel=.011, smooth=8, faces=6000, name='clay', factor=.5):
    """Volumes that overlap become one skin, smoothed where they meet."""
    o = join(objs, name); r = o.modifiers.new('r', 'REMESH'); r.mode = 'VOXEL'; r.voxel_size = voxel
    if smooth: s = o.modifiers.new('s', 'SMOOTH'); s.factor = factor; s.iterations = smooth
    o = baked(o); have = len(o.data.polygons) * 2
    if faces and have > faces: d = o.modifiers.new('d', 'DECIMATE'); d.ratio = faces / have; o = baked(o)
    return o

def tree(o):
    return BVHTree.FromPolygons([v.co for v in o.data.vertices], [p.vertices for p in o.data.polygons])

def front(bvh, x, z, out=0, y=-2):
    """The point of the surface that faces the viewer at x, z, and its normal."""
    p, n, *_ = bvh.ray_cast(Vector((x, y, z)), Vector((0, 1, 0))); return p + n * out, n

def shell(o, inside, thick, lift=0, smooth=3, name='shell'):
    """A layer over part of a surface: inside(point) says how much, from 0 to 1; it thins out to nothing at its edge."""
    me = o.data; amount = [max(0, min(1, inside(v.co))) for v in me.vertices]; keep = [p for p in me.polygons if max(amount[i] for i in p.vertices) > 0]; index, verts = {}, []
    for p in keep:
        for i in p.vertices:
            if i not in index: index[i] = len(verts); a = amount[i]; verts.append(me.vertices[i].co + me.vertices[i].normal * (thick * math.sqrt(a) + lift if a > 0 else -.012))
    m = bpy.data.meshes.new(name); m.from_pydata(verts, [], [tuple(index[i] for i in p.vertices) for p in keep]); m.update(); n = add(name, m)
    if smooth: s = n.modifiers.new('s', 'SMOOTH'); s.factor = .5; s.iterations = smooth; n = baked(n)
    return n

def studio(size=(900, 1100), at=(0, 0, .75), dist=5.2, height=1.15, turn=0, lens=70, samples=48, out='look.png', ground='#dfe6e6'):
    sc = bpy.context.scene; sc.render.engine = 'CYCLES'; p = bpy.context.preferences.addons['cycles'].preferences; p.compute_device_type = 'METAL'; p.get_devices()
    for d in p.devices: d.use = d.type == 'METAL'
    sc.cycles.device = 'GPU'; sc.cycles.samples = samples; sc.cycles.use_denoising = True; sc.view_settings.view_transform = 'Standard'; sc.render.resolution_x, sc.render.resolution_y = size
    w = bpy.data.worlds.new('w'); sc.world = w; w.use_nodes = True; w.node_tree.nodes['Background'].inputs[0].default_value = srgb('#dfeaf0'); w.node_tree.nodes['Background'].inputs[1].default_value = .55
    def lamp(loc, power, sz, color):
        l = bpy.data.lights.new('l', 'AREA'); l.energy = power; l.size = sz; l.color = srgb(color)[:3]; o = bpy.data.objects.new('l', l); o.location = loc; o.rotation_euler = (Vector(at) - Vector(loc)).to_track_quat('-Z', 'Y').to_euler(); sc.collection.objects.link(o)
    lamp((-2.4, -3, 3.4), 105, 1.6, '#fff1de'); lamp((3.4, -1.6, 1.8), 45, 2.5, '#d8ecff'); lamp((1.2, 3, 2.6), 60, 1.6, '#ffffff')
    g = ball((0, 0, -50), 50, seg=256); finish(g, ground, 'matte')
    c = bpy.data.cameras.new('c'); c.lens = lens; o = bpy.data.objects.new('c', c); a = math.radians(turn); o.location = (at[0] + math.sin(a) * dist, at[1] - math.cos(a) * dist, height); o.rotation_euler = (Vector(at) - o.location).to_track_quat('-Z', 'Y').to_euler(); sc.collection.objects.link(o); sc.camera = o
    sc.render.filepath = out; bpy.ops.render.render(write_still=True)
