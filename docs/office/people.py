"""The people of the office. person(look) sculpts one, facing -Y, arms held a little out; look says skin, hair and clothes."""
import math, random
from kit import *

def mixed(a, b, f):
    return [a[i] + (b[i] - a[i]) * f for i in range(3)] + [1]

def skin_color(base, red, spots):
    b, r = srgb(base), srgb(red)
    def color(p):
        f = 0
        for c, rad, k in spots: f = max(f, k * max(0, 1 - (p - Vector(c)).length / rad) ** 1.3)
        return mixed(b, r, min(f, 1))
    return color

def head(look):
    parts = [ball((0, .012, 1.145), (.288, .272, .262)), ball((0, -.03, 1.03), (.262, .235, .175)), ball((-.13, -.105, 1.018), (.125, .13, .112)), ball((.13, -.105, 1.018), (.125, .13, .112)), ball((0, -.13, .945), (.12, .105, .07)), tube([(0, .02, .78), (0, .015, .95)], [.075, .085])]
    parts += [ball((s * .285, .03, 1.075), (.034, .058, .072), (0, s * .18, s * .25)) for s in (-1, 1)]
    parts += [ball((0, -.268, 1.062), (.036, .036, .03)), ball((0, -.235, 1.085), (.026, .03, .045))]
    h = fuse(parts, .0095, 9, 9000, 'head'); base, red = look['skin'], look['blush']
    finish(h, skin_color(base, red, [((-.165, -.2, 1.018), .11, .75), ((.165, -.2, 1.018), .11, .75), ((0, -.3, 1.06), .055, .6), ((-.32, .03, 1.075), .08, .6), ((.32, .03, 1.075), .08, .6)]), 'skin', 'head'); out = [h]; bvh = tree(h)
    for s in (-1, 1):
        p, n = front(bvh, s * .108, 1.108, -.004); q = n.to_track_quat('-Y', 'Z').to_euler(); e = ball((0, 0, 0), (.041, .016, .058)); e.data.transform(Matrix.Translation(p) @ q.to_matrix().to_4x4()); e = finish(e, '#1a100d', 'gloss', 'head'); e['part'] = 'eye'; out.append(e)
        for dx, dz, r in ((-.013, .022, .0125), (.014, -.022, .0062)):
            g = ball((dx, -.0145, dz), (r, .005, r * 1.1), seg=20); g.data.transform(Matrix.Translation(p) @ q.to_matrix().to_4x4()); g = finish(g, '#ffffff', 'glow', 'head'); g['part'] = 'eye'; out.append(g)
        brow = [front(bvh, s * x, z, .006)[0] for x, z in ((.058, 1.196), (.098, 1.213), (.15, 1.2))]; b = finish(tube(brow, [.0125, .0165, .009], flat=.6), look['brow'], 'hair', 'head'); b['part'] = 'brow'; out.append(b)
    def lip(points, r): return tube([front(bvh, x, z, .002)[0] for x, z in points], r, seg=12)
    m = finish(lip([(-.058, .985), (-.03, .967), (0, .961), (.03, .967), (.058, .985)], [.0065, .0085, .009, .0085, .0065]), look['lip'], 'skin', 'head'); m['part'] = 'smile'; out.append(m)
    c, n = front(bvh, 0, .962, -.006); q = n.to_track_quat('-Y', 'Z').to_euler().to_matrix().to_4x4()
    def mouth(part, w, h, flat_top):
        vs = [(0, -.002, -h * .3)] + [(math.cos(a) * w, 0, (math.sin(a) * h * (.22 if math.sin(a) > 0 and flat_top else 1))) for a in [2 * math.pi * i / 40 for i in range(40)]]; me = bpy.data.meshes.new(part); me.from_pydata(vs, [], [(0, 1 + (i + 1) % 40, 1 + i) for i in range(40)]); o = add(part, me); s = o.modifiers.new('s', 'SOLIDIFY'); s.thickness = .02; s.offset = 0; o = baked(o); o.data.transform(Matrix.Translation(c) @ q @ Matrix.Translation((0, -.006, .012))); o = finish(o, '#5a1720', 'matte', 'head'); o['part'] = part; got = [o]
        if flat_top:
            t = ball((0, -.017, -h * .62), (w * .55, .006, h * .34), seg=24); t.data.transform(Matrix.Translation(c) @ q @ Matrix.Translation((0, 0, .012))); t = finish(t, '#e8707a', 'skin', 'head'); t['part'] = part
            u = box((0, -.015, h * .08), (w * 1.45, .01, h * .24), .005); u.data.transform(Matrix.Translation(c) @ q @ Matrix.Translation((0, 0, .012))); u = finish(u, '#fffaf2', 'gloss', 'head'); u['part'] = part; got += [t, u]
        return got
    out += mouth('joy', .066, .062, True) + mouth('oh', .026, .034, False)
    return h, bvh, out

def ribs(o, turn_axis, count, depth, center): # a knitted band: fine ridges around it
    for v in o.data.vertices:
        d = v.co - Vector(center); a = math.atan2(d.y, d.x); v.co += v.normal * depth * math.cos(a * count)
    return o

def clothes(look):
    top, trim, legs = look['top'], look['trim'], look['legs']; out = []
    torso = [ball((0, .005, .545), (.192, .158, .15)), ball((0, .005, .655), (.178, .142, .14)), ball((-.105, .005, .728), (.09, .085, .072)), ball((.105, .005, .728), (.09, .085, .072)), tube([(0, .005, .7), (0, .01, .81)], [.12, .082])]
    for s in (-1, 1):
        torso.append(tube([(s * .12, .005, .725), (s * .205, 0, .665), (s * .285, -.012, .575), (s * .345, -.03, .49)], [.074, .069, .064, .066]))
        for x, z in ((.232, .622), (.262, .6), (.29, .565)): torso.append(ball((s * x, -.005, z), (.062, .064, .014), (0, s * -.9, 0), 24)) # folds at the elbow
    body = fuse(torso, .0095, 5, 9000, 'top'); finish(body, top, 'cloth', 'body'); out.append(body); bvh = tree(body)
    hem = finish(ribs(ring((0, .005, .432), .172, .142, .031, flat=.62, n=132), 0, 44, .0022, (0, .005, .432)), trim, 'cloth', 'body'); out.append(hem)
    for s in (-1, 1):
        w = Vector((s * .352, -.033, .479)); d = Vector((s * .62, -.17, -.77)).normalized(); c = tube([w - d * .016, w + d * .024], [.056, .052], seg=40, steps=6); out.append(finish(c, trim, 'cloth', 'body'))
        hand = [ball(w + d * .066, (.043, .036, .047), (0, s * .72, 0))]; side = Vector((0, 1, 0)); across = d.cross(side).normalized()
        for k, (dy, l) in enumerate(((-.026, .046), (-.009, .056), (.009, .054), (.026, .042))): b = w + d * .085 + side * dy; hand.append(tube([b, b + d * l * .55 + across * .003 * s, b + d * l], [.0165, .0165, .014], seg=16, steps=5))
        t = w + d * .055 - side * .03; hand.append(tube([t, t - side * .022 + d * .018, t - side * .03 + d * .046], [.017, .017, .0145], seg=16, steps=5)); hand.append(tube([w - d * .02, w + d * .04], [.034, .036]))
        out.append(finish(fuse(hand, .0052, 3, 2600, 'hand'), look['skin'], 'skin', 'hand'))
    if look.get('hood'):
        hood = fuse([ring((0, .03, .8), .118, .112, .044, (.32, 0, 0), wave=.0), ball((0, .13, .785), (.135, .075, .085), (-.25, 0, 0)), ball((0, .155, .735), (.085, .05, .06))], .0095, 6, 4200, 'hood'); out.append(finish(hood, top, 'cloth', 'body')); hb = tree(hood)
        for s in (-1, 1):
            p = [front(bvh, s * x, z, .007)[0] for x, z in ((.048, .742), (.052, .7), (.049, .655), (.055, .612))]; out.append(finish(tube(p, .0062, seg=12), look['cord'], 'cloth', 'body')); out.append(finish(tube([p[-1], p[-1] + Vector((0, -.002, -.026))], .0085, seg=14, steps=3), look['cord'], 'plastic', 'body'))
        pocket = shell(body, lambda p: min((.118 - abs(p.x) - max(0, p.z - .5) * .55) * 90, (p.z - .462) * 90, (.575 - p.z) * 90) if p.y < -.05 else 0, .012, .001, 1); out.append(finish(pocket, top, 'cloth', 'body'))
    else: out.append(finish(ribs(ring((0, .012, .8), .094, .092, .027, (.12, 0, 0), n=96), 0, 30, .0016, (0, .012, .8)), trim, 'cloth', 'body'))
    if look.get('stripe'):
        for z in (.515, .575, .635): out += [finish(o, look['stripe'], 'cloth', 'body') for o in belt(bvh, z, .0135, .205)]
    trousers = [ball((0, .008, .425), (.166, .138, .085))]
    for s in (-1, 1):
        trousers.append(tube([(s * .082, .008, .42), (s * .094, .0, .27), (s * .1, .004, .125)], [.09, .08, .074]))
        for z in (.172, .146): trousers.append(ball((s * .1, 0, z), (.08, .08, .014), (.16 * s, .1, 0), 32))
    out.append(finish(fuse(trousers, .0095, 4, 5200, 'legs'), legs, 'cloth', 'legs'))
    for s in (-1, 1):
        out.append(finish(ring((s * .1, .004, .112), .069, .069, .017), look['cuff'], 'cloth', 'foot'))
        out.append(finish(tube([(s * .1, .004, .06), (s * .1, .004, .12)], [.05, .052]), look['sock'], 'cloth', 'foot'))
        out.append(finish(fuse([ball((s * .106, -.088, .058), (.066, .085, .046)), ball((s * .103, .012, .066), (.06, .072, .056)), ball((s * .104, -.04, .078), (.052, .07, .046))], .0072, 6, 3000, 'shoe'), look['shoe'], 'plastic', 'foot'))
        out.append(finish(fuse([ball((s * .106, -.092, .022), (.073, .092, .026)), ball((s * .103, .018, .022), (.066, .078, .026)), box((s * .104, -.035, .022), (.126, .12, .046), .02)], .0065, 4, 1800, 'sole'), '#fbfaf6', 'plastic', 'foot'))
        sb = [(-.098, .1), (-.074, .112), (-.05, .12)]
        for y, z in sb: out.append(finish(tube([(s * .104 - .03, y + .006, z - .012), (s * .104, y, z), (s * .104 + .03, y + .006, z - .012)], .0062, seg=10, steps=6), '#fbfaf6', 'cloth', 'foot'))
    return out

def belt(bvh, z, half, reach, n=120):
    """A knitted stripe around the torso at a height, left out where the arms begin."""
    rows, runs, run = 6, [], []
    for i in range(n + 1):
        a = 2 * math.pi * i / n + math.pi / 2; d = Vector((math.cos(a), math.sin(a), 0)); line = []
        for k in range(rows):
            f = k / (rows - 1) * 2 - 1; p, nor, *_ = bvh.ray_cast(Vector((0, .005, z + f * half)), d); line.append(p + d * (.0042 * math.sqrt(max(0, 1 - f * f)) - .0012) if p else None)
        if all(line) and max((q - Vector((0, .005, q.z))).length for q in line) < reach: run.append(line)
        else: runs.append(run); run = []
    runs.append(run); out = []
    for r in runs:
        if len(r) < 3: continue
        me = bpy.data.meshes.new('stripe'); me.from_pydata([p for l in r for p in l], [], [(i * rows + k, i * rows + k + 1, (i + 1) * rows + k + 1, (i + 1) * rows + k) for i in range(len(r) - 1) for k in range(rows - 1)]); me.update(); me.flip_normals() if me.polygons[0].normal.dot(me.polygons[0].center - Vector((0, .005, z))) < 0 else None; out.append(add('stripe', me))
    return out

def lock(points, r, flat=.62): return tube(points, [r * .55, r, r * .92, r * .12] if len(points) == 4 else r, seg=18, steps=9, flat=flat)

def hair(h, look):
    style, out = look['style'], []; rnd = random.Random(7)
    def cap(line, thick): return shell(h, line, thick, 0, 4)
    ear = lambda p: min(1, max(0, math.hypot((p.y - .02) / .075, (p.z - 1.065) / .1) - 1) * 5) if abs(p.x) > .2 and p.y < .09 else 1
    back = lambda p, top=1.24, slope=1.1: min(1, (p.z - (top - max(0, p.y + .2) * slope)) * 26) * ear(p) if p.z > .93 else 0
    if style == 'quiff':
        base = cap(lambda p: back(p, 1.262, 1.05), .034); locks = []
        for i in range(7): # swept up from the left parting and over to the right, no two alike
            x = -.185 + i * .062; e = 1 - ((x - .02) / .25) ** 2; j = rnd.uniform(-.016, .016); locks.append(lock([(x, -.235 + abs(x) * .34, 1.29 - abs(x) * .3), (x + .02 + j, -.275 + abs(x) * .3, 1.36 + e * .04 + j), (x + .075 + j, -.2 + abs(x) * .16, 1.42 + e * .055 - j), (x + .135, -.06 + j * 2, 1.425 + e * .03)], .058 * (.7 + .34 * e)))
        for i in range(4):
            x = -.13 + i * .09; j = rnd.uniform(-.02, .02); locks.append(lock([(x - .03, -.12 + j, 1.4), (x + .03, .02, 1.445 + j * .5), (x + .06, .16 + j, 1.38), (x + .045, .265, 1.24 + j)], .062))
        locks.append(lock([(.06, .1, 1.43), (.03, .2, 1.45), (-.02, .26, 1.41), (-.05, .3, 1.36)], .03))
        out.append(finish(fuse([base_solid(base)] + locks, .0085, 2, 9000, 'hair'), look['hair'], 'hair', 'head'))
        beard = shell(h, lambda p: min((.992 + max(0, abs(p.x) - .15) * .95 - p.z) * 22, 1, (.0 - p.y) * 22, (p.z - .872) * 30) * (min(1, max(0, (p.x / .086) ** 2 + ((p.z - .985) / .047) ** 2 - 1) * 2.2) if p.y < -.1 else 1), .015, .001, 6); out.append(finish(beard, look['hair'], 'hair', 'head'))
    elif style == 'bun':
        base = cap(lambda p: back(p, 1.25, .95), .036); locks = []
        for i in range(8):
            x = -.17 + i * .046; locks.append(lock([(.09 + x * .1, -.2, 1.385), (x * .6 + .02, -.272, 1.345), (x * .98, -.292 + abs(x) * .32, 1.275), (x * 1.22, -.268 + abs(x) * .36, 1.215 - abs(x) * .2)], .041))
        for s in (-1, 1): locks.append(lock([(s * .2, -.16, 1.3), (s * .275, -.12, 1.19), (s * .295, -.115, 1.07), (s * .272, -.135, .985)], .036)); locks.append(lock([(s * .1, .05, 1.42), (s * .23, .1, 1.33), (s * .25, .19, 1.17), (s * .12, .25, 1.05)], .055))
        out.append(finish(fuse([base_solid(base)] + locks, .0085, 2, 9000, 'hair'), look['hair'], 'hair', 'head'))
        bun = [ball((0, .06, 1.525), (.105, .1, .092))] + [tube([(math.cos(a) * .03, .06 + math.sin(a) * .03, 1.61), (math.cos(a + .7) * .098, .06 + math.sin(a + .7) * .094, 1.555), (math.cos(a + 1.5) * .092, .06 + math.sin(a + 1.5) * .09, 1.48), (math.cos(a + 2) * .05, .06 + math.sin(a + 2) * .05, 1.445)], [.02, .034, .034, .02], seg=14, steps=7) for a in [i * math.pi / 4 for i in range(8)]]
        out.append(finish(fuse(bun, .0075, 1, 4500, 'bun'), look['hair'], 'hair', 'head')); out.append(finish(ring((0, .058, 1.44), .056, .054, .019), look['tie'], 'cloth', 'head'))
        for s in (-1, 1): out.append(finish(ball((s * .318, .012, .992), .0165, seg=20), '#fff6e6', 'gloss', 'head'))
    elif style == 'curls':
        base = cap(lambda p: back(p, 1.245, .9), .04); blobs = []
        for i in range(120):
            k = (i + .5) / 120; z = 1 - k * 1.45; a = i * 2.39996; r = math.sqrt(max(0, 1 - z * z)); p = Vector((r * math.cos(a) * .325, r * math.sin(a) * .31 + .035, 1.17 + z * .29))
            if p.y < -.1 and p.z < 1.27 + abs(p.x) * -.1: continue
            blobs.append(ball(p, .05 + rnd.random() * .012, seg=16))
        out.append(finish(fuse([base_solid(base)] + blobs, .0095, 2, 11000, 'hair'), look['hair'], 'hair', 'head'))
    elif style == 'long':
        base = cap(lambda p: back(p, 1.262, .8), .036); locks = []
        for i in range(7):
            x = -.16 + i * .053; locks.append(lock([(-.07, -.17, 1.415), (x * .5 - .04, -.265, 1.365), (x, -.29 + abs(x) * .3, 1.285), (x * 1.3 + .02, -.262 + abs(x) * .38, 1.2)], .042))
        for i in range(13):
            a = math.pi * (-.06 + i * 1.12 / 12); c, s = math.cos(a), math.sin(a); locks.append(lock([(c * .18, .02 + s * .16, 1.38), (c * .315, .02 + s * .285, 1.17), (c * .325, .03 + s * .275, .97), (c * .24, .01 + s * .25, .82)], .068))
        out.append(finish(fuse([base_solid(base)] + locks, .0095, 2, 11000, 'hair'), look['hair'], 'hair', 'head'))
    elif style == 'beanie':
        wool = shell(h, lambda p: min(1, (p.z - 1.215 + p.y * .1) * 40), .04, 0, 5); ball_top = fuse([base_solid(wool), ball((0, .04, 1.4), (.2, .19, .085))], .0095, 7, 5000, 'cap'); out.append(finish(ball_top, look['cap'], 'cloth', 'head'))
        out.append(finish(ribs(ring((0, .015, 1.235), .3, .29, .043, (.1, 0, 0), flat=.55, n=144), 0, 48, .003, (0, .015, 1.235)), look['band'], 'cloth', 'head')); pom = [ball(Vector((math.cos(i * 2.4) * math.sqrt(1 - (1 - 2 * (i + .5) / 40) ** 2), math.sin(i * 2.4) * math.sqrt(1 - (1 - 2 * (i + .5) / 40) ** 2), 1 - 2 * (i + .5) / 40)) * .05 + Vector((0, .045, 1.52)), .021, seg=12) for i in range(40)] + [ball((0, .045, 1.52), .055)]
        out.append(finish(fuse(pom, .008, 1, 2600, 'pom'), look['band'], 'cloth', 'head')); locks = [lock([(s * (.2 + i * .035), -.17 + i * .05, 1.26), (s * (.235 + i * .03), -.17 + i * .06, 1.2), (s * (.26 + i * .02), -.14 + i * .06, 1.13), (s * (.262 + i * .015), -.12 + i * .06, 1.07 - i * .02)], .036) for s in (-1, 1) for i in range(3)]; out.append(finish(fuse(locks, .0085, 2, 2600, 'hair'), look['hair'], 'hair', 'head'))
    if look.get('glasses'):
        bvh = tree(h)
        for s in (-1, 1): p, n = front(bvh, s * .11, 1.1, .03); out.append(finish(ring(p, .078, .078, .0085, (math.pi / 2 - .02, 0, s * .32), seg=12, n=48), look['glasses'], 'plastic', 'head')); out.append(finish(tube([p + Vector((s * .074, .02, .01)), (s * .285, -.1, 1.115), (s * .3, .03, 1.115)], .0075, seg=10), look['glasses'], 'plastic', 'head'))
        out.append(finish(tube([(-.036, front(bvh, -.036, 1.1, .03)[0].y - .006, 1.108), (0, front(bvh, 0, 1.12, .03)[0].y - .008, 1.118), (.036, front(bvh, .036, 1.1, .03)[0].y - .006, 1.108)], .0075, seg=10), look['glasses'], 'plastic', 'head'))
    if look.get('phones'):
        arc = [(math.cos(a) * .355, .035, 1.13 + math.sin(a) * .39) for a in [math.pi * i / 12 for i in range(13)]]; out.append(finish(tube(arc, .021, seg=16, flat=.6, steps=6), look['phones'], 'plastic', 'head'))
        for s in (-1, 1): out.append(finish(tube([(s * .3, .03, 1.09), (s * .355, .03, 1.09)], [.075, .07], seg=36, steps=5), '#2a3338', 'cloth', 'head')); out.append(finish(tube([(s * .35, .03, 1.09), (s * .378, .03, 1.09)], [.066, .052], seg=36, steps=5), look['phones'], 'plastic', 'head'))
    return out

def base_solid(o): # an open layer needs a thickness before it can be fused
    s = o.modifiers.new('s', 'SOLIDIFY'); s.thickness = .05; s.offset = -1; return baked(o)

LOOKS = {
    'jonas': dict(skin='#f0bd98', blush='#e8806c', lip='#a8503f', brow='#5a3418', hair='#6b3f1f', style='quiff', top='#3a7cb8', trim='#2c639a', cord='#f4f0e6', hood=True, legs='#3a4654', cuff='#4a5868', sock='#f4f0e6', shoe='#e9eef0'),
    'maya': dict(skin='#b87850', blush='#c4553f', lip='#7a2f2a', brow='#1e1312', hair='#2a1a18', style='bun', tie='#f2d7dc', top='#d2577e', trim='#b23f66', stripe='#f7e7e4', legs='#34506a', cuff='#4a6a86', sock='#f7e7e4', shoe='#f4f0e6'),
    'ade': dict(skin='#7a4a30', blush='#9c4a38', lip='#54231d', brow='#15100f', hair='#1b1413', style='curls', phones='#f2efe6', top='#4f9d86', trim='#3b7f6c', hood=True, cord='#f4f0e6', legs='#4b4038', cuff='#5e5148', sock='#f4f0e6', shoe='#35424a'),
    'lena': dict(skin='#f6cfae', blush='#ec8f7c', lip='#b25a4c', brow='#a8763a', hair='#e2b062', style='long', glasses='#2d3b42', top='#efe7d6', trim='#d9ceb8', stripe='#7d97a5', legs='#6b7f73', cuff='#7f9387', sock='#efe7d6', shoe='#c9705c'),
    'tom': dict(skin='#e2a87e', blush='#d9705c', lip='#9b4a3c', brow='#3a2a20', hair='#4a3226', style='beanie', cap='#6e7f8c', band='#8f9faa', top='#5d6f7a', trim='#4b5b65', legs='#7a6a58', cuff='#8d7d6a', sock='#efe7d6', shoe='#f4f0e6'),
}

def person(name):
    look = LOOKS[name]; h, _, parts = head(look); return parts + hair(h, look) + clothes(look)

if __name__ == '__main__':
    import sys
    reset(); name = sys.argv[1]; turn = float(sys.argv[2]) if len(sys.argv) > 2 else -20
    for o in person(name):
        if o.get('part') in ('joy', 'oh'): bpy.data.objects.remove(o)
    print(name, 'triangles', sum(len(p.vertices) - 2 for o in bpy.data.objects if o.type == 'MESH' for p in o.data.polygons)); studio(turn=turn, out=sys.argv[3], samples=32, size=(700, 900))
