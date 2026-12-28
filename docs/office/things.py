"""What is not a person: the agent, the relay, the cat, and the furniture."""
import math, random
from kit import *
from people import ribs, lock

def lathe(profile, loc=(0, 0, 0), seg=64):
    """Turned on a wheel: (radius, height) from the bottom to the top."""
    verts, faces = [], []; n = len(profile)
    for r, z in profile:
        for k in range(seg): a = 2 * math.pi * k / seg; verts.append((loc[0] + math.cos(a) * max(r, 1e-4), loc[1] + math.sin(a) * max(r, 1e-4), loc[2] + z))
    for i in range(n - 1):
        for k in range(seg): j = (k + 1) % seg; faces.append((i * seg + k, i * seg + j, (i + 1) * seg + j, (i + 1) * seg + k))
    me = bpy.data.meshes.new('lathe'); me.from_pydata(verts, [], faces); me.update(); return add('lathe', me)

def hose(points, r, ridges=60):
    o = tube(points, r, seg=20, steps=22); n = 20; m = len(o.data.vertices) // n
    for i in range(m):
        c = sum((o.data.vertices[i * n + k].co for k in range(n)), Vector()) / n; f = 1 + .13 * math.sin(i * 1.9)
        for k in range(n): v = o.data.vertices[i * n + k]; v.co = c + (v.co - c) * f
    return o

def glyph(points, r, depth=.006): return tube(points, r, seg=12, steps=8)

def placed(o, m): o.data.transform(m); return o

def eyes(out, at, gap, w, h, color, tilt=0, bone='head', y=0):
    """The three looks of a face made of light: at rest, happy, surprised."""
    for s in (-1, 1):
        c = Vector(at) + Vector((s * gap, 0, 0))
        e = finish(ball(c, (w, .008, h), seg=28), color, 'glow', bone); e['part'] = 'eye'; out.append(e)
        j = finish(tube([c + Vector((-w * 1.5, 0, -h * .35)), c + Vector((0, 0, h * .6)), c + Vector((w * 1.5, 0, -h * .35))], w * .52, seg=12, steps=9), color, 'glow', bone); j['part'] = 'joyeye'; out.append(j)
        o = finish(ring(c, w * 1.55, h * 1.12, w * .46, (math.pi / 2, 0, 0), seg=10, n=36), color, 'glow', bone); o['part'] = 'oheye'; out.append(o)
        z = finish(tube([c + Vector((-w * 1.4, 0, 0)), c + Vector((0, 0, -h * .32)), c + Vector((w * 1.4, 0, 0))], w * .42, seg=10, steps=8), color, 'glow', bone); z['part'] = 'sleepeye'; out.append(z)

def glove(w, d, color, s, size=1.0):
    d = d.normalized(); side = Vector((0, 1, 0)); hand = [ball(w + d * .05 * size, (.05 * size, .044 * size, .05 * size))]
    for dy, l in ((-.03, .05), (0, .058), (.03, .05)): b = w + d * .07 * size + side * dy * size; hand.append(tube([b, b + d * l * size], .021 * size, seg=14, steps=5))
    t = w + d * .04 * size - side * .036 * size; hand.append(tube([t, t - side * .03 * size + d * .03 * size], .021 * size, seg=14, steps=5))
    return [finish(fuse(hand, .006, 3, 1800, 'hand'), color, 'plastic', 'hand'), finish(ribs(ring(w + d * .004, .036 * size, .036 * size, .014 * size, (0, s * math.acos(max(-1, min(1, -d.z))) * -1, 0), n=48), 0, 1, 0, w), color, 'plastic', 'hand')]

def robot(accent='#3a7cb8', deep='#2c639a'):
    """Jonas's agent: small, round, all goodwill."""
    out, shellc, darkc = [], '#f4f2ec', '#2b363c'
    out.append(finish(box((0, 0, .8), (.56, .44, .42), .17, seg=12), shellc, 'plastic', 'head'))
    out.append(finish(box((0, -.185, .8), (.455, .1, .3), .048, seg=8), '#10181c', 'gloss', 'head'))
    eyes(out, (0, -.237, .815), .1, .025, .042, '#9be8ff')
    sm = finish(tube([(-.035, -.238, .735), (0, -.238, .722), (.035, -.238, .735)], .0065, seg=10, steps=8), '#9be8ff', 'glow', 'head'); sm['part'] = 'smile'; out.append(sm)
    oh = finish(ring((0, -.238, .727), .016, .02, .006, (math.pi / 2, 0, 0), seg=10, n=28), '#9be8ff', 'glow', 'head'); oh['part'] = 'oh'; out.append(oh)
    jo = finish(tube([(-.045, -.238, .742), (-.025, -.238, .718), (0, -.238, .71), (.025, -.238, .718), (.045, -.238, .742)], .0095, seg=10, steps=6), '#9be8ff', 'glow', 'head'); jo['part'] = 'joy'; out.append(jo)
    for s in (-1, 1):
        out.append(finish(tube([(s * .268, .0, .8), (s * .312, .0, .8)], [.088, .06], seg=40, steps=4), accent, 'plastic', 'head')); out.append(finish(tube([(s * .33, .0, .8), (s * .35, .0, .8)], [.04, .034], seg=32, steps=3), shellc, 'plastic', 'head'))
    out.append(finish(tube([(0, .02, 1.0), (.004, .02, 1.05), (.018, .02, 1.1)], .0095, seg=12), darkc, 'metal', 'head')); out.append(finish(lathe([(0, 0), (.045, 0), (.05, .012), (.036, .03), (0, .034)], (0, .02, 1.0), 40), accent, 'plastic', 'head')); out.append(finish(ball((.022, .02, 1.128), .034, seg=32), accent, 'plastic', 'head'))
    out.append(finish(hose([(0, .01, .55), (0, .01, .62)], [.085, .085]), darkc, 'matte', 'body'))
    out.append(finish(fuse([ball((0, .005, .4), (.2, .17, .175)), ball((0, .005, .31), (.185, .16, .12)), ball((0, .005, .5), (.13, .115, .08))], .0095, 8, 6000), shellc, 'plastic', 'body'))
    out.append(finish(ring((0, .005, .335), .194, .167, .0085, seg=10), darkc, 'matte', 'body')); out.append(finish(ring((0, .005, .565), .092, .086, .018), accent, 'plastic', 'body'))
    out.append(finish(tube([(0, -.158, .44), (0, -.174, .438)], [.044, .04], seg=36, steps=3), accent, 'plastic', 'body')); led = finish(ball((0, -.176, .438), (.024, .01, .024), seg=28), '#9be8ff', 'glow', 'body'); out.append(led)
    for s in (-1, 1):
        sh, el, wr = Vector((s * .17, .0, .47)), Vector((s * .275, .0, .4)), Vector((s * .335, -.03, .3)); out.append(finish(ball(sh + Vector((s * .012, 0, 0)), .052, seg=32), accent, 'plastic', 'body')); out.append(finish(hose([sh, el, wr], .029), darkc, 'matte', 'arm')); out += glove(wr, wr - el, shellc, s, .95)
        out.append(finish(hose([(s * .085, .005, .26), (s * .092, 0, .12)], .036), darkc, 'matte', 'legs'))
        out.append(finish(fuse([ball((s * .095, -.045, .06), (.074, .1, .056)), ball((s * .095, .01, .075), (.066, .072, .062))], .008, 6, 2400), accent, 'plastic', 'foot')); out.append(finish(fuse([ball((s * .095, -.045, .02), (.08, .106, .024)), ball((s * .095, .015, .02), (.07, .072, .024))], .0075, 3, 1500), darkc, 'matte', 'foot'))
    return out

def relay():
    """The small server that one of you runs: it says stop, and it sleeps when it is down."""
    out, petrol, deep, amber = [], '#2f5d68', '#1f444d', '#ffb52e'
    out.append(finish(box((0, 0, .64), (.82, .56, 1.12), .13, seg=10), petrol, 'plastic', 'body')); out.append(finish(box((0, -.262, .64), (.7, .07, 1.0), .034, seg=6), deep, 'plastic', 'body'))
    out.append(finish(box((0, -.285, .9), (.6, .05, .38), .024, seg=6), '#0e1719', 'gloss', 'body')); eyes(out, (0, -.313, .925), .13, .034, .056, amber, bone='head')
    sm = finish(tube([(-.05, -.313, .815), (0, -.313, .795), (.05, -.313, .815)], .0085, seg=10, steps=8), amber, 'glow', 'head'); sm['part'] = 'smile'; out.append(sm); oh = finish(ring((0, -.313, .803), .022, .026, .0078, (math.pi / 2, 0, 0), seg=10, n=30), amber, 'glow', 'head'); oh['part'] = 'oh'; out.append(oh); jo = finish(tube([(-.06, -.313, .825), (-.03, -.313, .793), (0, -.313, .783), (.03, -.313, .793), (.06, -.313, .825)], .012, seg=10, steps=6), amber, 'glow', 'head'); jo['part'] = 'joy'; out.append(jo)
    for i in range(3):
        z = .58 - i * .145; out.append(finish(box((0, -.292, z), (.6, .035, .11), .016, seg=4), '#e9eeee', 'plastic', 'body')); out.append(finish(tube([(-.23, -.308, z - .02), (-.225, -.334, z - .02), (-.06, -.334, z - .02), (-.055, -.308, z - .02)], .0085, seg=10, steps=6), '#7f959b', 'metal', 'body'))
        for k in range(5): out.append(finish(box((.0 + k * .032, -.311, z), (.013, .006, .06), .0028, seg=2), '#5b7076', 'matte', 'body'))
        led = finish(ball((.24, -.312, z), (.018, .01, .018), seg=20), amber, 'glow', 'body'); led['part'] = f'led{i}'; out.append(led)
    for s in (-1, 1):
        for y in (-.17, .17): out.append(finish(lathe([(0, 0), (.06, 0), (.068, .012), (.06, .05), (.045, .1), (0, .1)], (s * .29, y, 0), 36), deep, 'matte', 'body'))
        for k in range(4): out.append(finish(tube([(s * .413, -.1, .95 - k * .055), (s * .413, .1, .95 - k * .055)], .011, seg=10, steps=4), deep, 'matte', 'body'))
        sh, el, wr = Vector((s * .4, -.04, .72)), Vector((s * .53, -.06, .6)), Vector((s * .56, -.13, .44)); out.append(finish(tube([(s * .395, -.04, .72), (s * .425, -.04, .72)], [.066, .056], seg=36, steps=4), deep, 'plastic', 'body')); out.append(finish(hose([sh, el, wr], .034), '#2b363c', 'matte', 'arm')); out += glove(wr, wr - el, '#f4f2ec', s, 1.12)
    out.append(finish(ribs(ring((0, .0, 1.205), .3, .17, .02, n=60), 0, 1, 0, (0, 0, 0)), deep, 'matte', 'body'))
    return out

def paddle():
    """Held by its handle at the origin: an amber sign with an open hand."""
    out = [finish(tube([(0, 0, -.1), (0, 0, .25)], [.02, .017], seg=20), '#e8d3ae', 'matte'), finish(tube([(0, 0, -.1), (0, 0, .03)], .025, seg=20), '#2b363c', 'cloth')]
    disc = tube([(0, .02, .46), (0, -.02, .46)], .235, seg=8, steps=2, caps=False, tilt=math.pi / 8); o = disc.modifiers.new('b', 'BEVEL'); o.width = .012; o.segments = 4; o.limit_method = 'ANGLE'; out.append(finish(baked(disc), '#ffffff', 'plastic'))
    face = tube([(0, .024, .46), (0, -.026, .46)], .2, seg=8, steps=2, caps=False, tilt=math.pi / 8); o = face.modifiers.new('b', 'BEVEL'); o.width = .008; o.segments = 3; o.limit_method = 'ANGLE'; out.append(finish(baked(face), '#ffab1f', 'plastic'))
    for side in (-1, 1):
        y = side * .03; palm = [ball((0, y, .415), (.062, .014, .058), seg=28)] + [tube([(x, y, .43), (x * 1.25, y, z)], [.0165, .0155], seg=12, steps=4, flat=1) for x, z in ((-.045, .53), (-.016, .557), (.015, .55), (.044, .52))] + [tube([(side * .05, y, .4), (side * .098, y, .455)], .0165, seg=12, steps=4)]; out.append(finish(fuse(palm, .006, 3, 2600), '#ffffff', 'plastic'))
    return out

def cat():
    """Asleep where it is warm: on the relay."""
    fur, pale, stripe = srgb('#8a939b'), srgb('#f3efe8'), srgb('#646d76')
    def coat(p):
        belly = max(0, min(1, (.075 - p.z) * 14 + (-.06 - p.y) * 4)); c = [fur[i] + (pale[i] - fur[i]) * belly for i in range(3)]; k = max(0, math.sin(p.x * 46)) ** 3 * (1 if p.z > .11 else 0) * .85; return [c[i] + (stripe[i] - c[i]) * k for i in range(3)] + [1]
    body = fuse([ball((.02, .01, .105), (.235, .15, .115)), ball((.14, .02, .115), (.13, .14, .115)), ball((-.15, -.03, .12), (.1, .1, .09)), tube([(.23, .06, .06), (.29, -.04, .05), (.21, -.15, .045), (.05, -.185, .045), (-.05, -.18, .047)], [.045, .042, .038, .036, .03]), ball((-.2, -.13, .04), (.045, .06, .032)), ball((-.12, -.15, .04), (.045, .06, .032))], .0085, 8, 7000); out = [finish(body, coat, 'cloth', 'body')]
    c = Vector((-.215, -.075, .185)); h = fuse([ball(c, (.112, .098, .09)), ball(c + Vector((-.035, -.075, -.025)), (.038, .035, .028)), ball(c + Vector((.02, -.08, -.025)), (.038, .035, .028))] + [tube([c + Vector((s * .062, .015, .055)), c + Vector((s * .082, .02, .13))], [.04, .009], seg=16, steps=6, flat=.55) for s in (-1, 1)], .007, 5, 5000)
    def face(p): q = p - c; m = max(0, min(1, 1.6 - (q - Vector((-.005, -.09, -.03))).length * 22)); k = max(0, math.sin(q.x * 60 + 1.4)) ** 4 * (1 if q.z > .03 and q.y < .02 else 0) * .8; b = [fur[i] + (stripe[i] - fur[i]) * k for i in range(3)]; return [b[i] + (pale[i] - b[i]) * m for i in range(3)] + [1]
    out.append(finish(h, face, 'cloth', 'head')); bvh = tree(h)
    for s in (-1, 1): out.append(finish(tube([front(bvh, c.x - .006 + s * x, c.z + z, .002)[0] for x, z in ((.028, .012), (.047, .001), (.068, .013))], .0048, seg=10, steps=7), '#2b2422', 'matte', 'head'))
    out.append(finish(ball(front(bvh, c.x - .006, c.z - .012, .004)[0], (.0115, .008, .0085), seg=20), '#e58a8f', 'skin', 'head'))
    return out

WOOD, PETROL, STEEL = '#e2bd8c', '#2f5d68', '#8fa3a8'
def desk(z=.82, w=1.9, d=.86):
    out = [finish(box((0, 0, z), (w, d, .06), .028, seg=6), WOOD, 'matte')]
    for s in (-1, 1):
        for y in (-.3, .3): out.append(finish(tube([(s * (w / 2 - .2), y * .8, z - .03), (s * (w / 2 - .08), y * 1.15, .02)], [.036, .024], seg=24, steps=6), '#f1efe8', 'plastic')); out.append(finish(lathe([(0, 0), (.03, 0), (.032, .01), (.026, .03), (0, .032)], (s * (w / 2 - .078), y * 1.16, 0), 24), PETROL, 'matte'))
        out.append(finish(tube([(s * (w / 2 - .17), -.24, z - .16), (s * (w / 2 - .17), .24, z - .16)], .017, seg=16, steps=3), '#f1efe8', 'plastic'))
    out.append(finish(box((w / 2 - .42, .02, z - .12), (.46, .66, .17), .025, seg=4), PETROL, 'plastic')); out.append(finish(box((w / 2 - .42, -.315, z - .12), (.42, .02, .13), .009, seg=3), '#3d717d', 'plastic')); out.append(finish(ball((w / 2 - .42, -.336, z - .12), .017, seg=20), WOOD, 'plastic'))
    return out

def monitor(z=.85):
    out = [finish(box((0, .24, z + .5), (1.06, .055, .68), .026, seg=6), '#f1efe8', 'plastic'), finish(box((0, .212, z + .525), (1.0, .02, .59), .009, seg=3), '#0f191d', 'gloss'), finish(tube([(0, .29, z + .42), (0, .33, z + .2), (0, .27, z + .02)], [.035, .04, .05], seg=24, flat=.6), STEEL, 'metal'), finish(lathe([(0, 0), (.17, 0), (.178, .008), (.17, .018), (.05, .026), (0, .026)], (0, .25, z), 56), STEEL, 'metal')]
    out.append(finish(ball((0, .21, z + .197), (.01, .006, .01), seg=16), '#9be8ff', 'glow')); return out

def keyboard(z=.85):
    out = [finish(box((0, -.12, z + .012), (.6, .215, .024), .011, seg=3), '#e9eeee', 'plastic')]; keys = {c: [] for c in ('#ffffff', '#c4d2d6', '#ffb52e')}
    for r in range(4):
        n = 13; span = .55
        for k in range(n):
            if r == 3 and 3 < k < 9: continue
            c = '#ffb52e' if (r, k) == (0, 0) else '#c4d2d6' if k in (0, n - 1) or r == 3 else '#ffffff'; keys[c].append(box((-span / 2 + (k + .5) * span / n, -.048 - r * .046, z + .031), (.0365, .039, .02), .007, seg=2))
        if r == 3: keys['#ffffff'].append(box((-span / 2 + 6.5 * span / n, -.048 - r * .046, z + .031), (span / n * 5 - .006, .039, .02), .007, seg=2))
    out += [finish(join(v, 'keys'), c, 'plastic') for c, v in keys.items() if v]
    out.append(finish(fuse([ball((.42, -.13, z + .012), (.038, .058, .026))], .006, 2, 900), '#ffffff', 'plastic')); return out

def mug(loc, color):
    x, y, z = loc; return [finish(lathe([(0, 0), (.042, 0), (.05, .008), (.054, .05), (.055, .105), (.051, .111), (.046, .106), (.045, .05), (.04, .018), (0, .014)], loc, 48), color, 'plastic'), finish(tube([(x + .05, y, z + .085), (x + .09, y, z + .08), (x + .092, y, z + .04), (x + .052, y, z + .026)], .0095, seg=12, steps=8), color, 'plastic'), finish(ball((x, y, z + .088), (.0455, .0455, .002), seg=32), '#5a3622', 'gloss')]

def duck(loc):
    v = Vector(loc); return [finish(fuse([ball(v + Vector((0, .01, .045)), (.052, .066, .044)), ball(v + Vector((0, .066, .066)), (.022, .03, .022)), ball(v + Vector((0, -.026, .11)), (.04, .04, .038))], .0055, 4, 3000), '#ffd447', 'plastic'), finish(fuse([ball(v + Vector((0, -.07, .102)), (.019, .022, .007))], .0035, 2, 500), '#f07a3c', 'plastic')] + [finish(ball(v + Vector((s * .02, -.055, .121)), (.0062, .005, .0075), seg=14), '#1a1412', 'gloss') for s in (-1, 1)]

def desk_lamp(loc):
    v = Vector(loc); a, b, c = v + Vector((0, .02, .03)), v + Vector((.09, .05, .25)), v + Vector((-.06, .0, .43)); out = [finish(lathe([(0, 0), (.082, 0), (.088, .01), (.08, .024), (.02, .034), (0, .034)], loc, 48), PETROL, 'plastic')]
    out += [finish(tube([a, b], .0095, seg=14, steps=3), STEEL, 'metal'), finish(tube([b, c], .0095, seg=14, steps=3), STEEL, 'metal'), finish(ball(b, .021, seg=24), PETROL, 'plastic'), finish(ball(a, .021, seg=24), PETROL, 'plastic')]
    shade = lathe([(0, .1), (.03, .1), (.042, .085), (.095, .0), (.1, -.004), (.09, .002), (.036, .078), (0, .085)], (0, 0, 0), 48); m = Matrix.Translation(c + Vector((-.012, -.02, -.05))) @ Euler((-.35, .35, 0)).to_matrix().to_4x4(); out.append(finish(placed(shade, m), PETROL, 'plastic')); out.append(finish(placed(ball((0, 0, .03), (.034, .034, .034), seg=24), m), '#fff2d0', 'glow')); return out

def plant(loc, scale=1.0, seed=1, kind='broad'):
    rnd = random.Random(seed); out = [finish(lathe([(0, 0), (.19, 0), (.205, .015), (.235, .3), (.248, .4), (.256, .415), (.25, .432), (.228, .43), (.222, .385), (0, .375)], (0, 0, 0), 64), '#f1efe8', 'plastic'), finish(ribs(ring((0, 0, .3), .239, .239, .012, n=64), 0, 1, 0, (0, 0, 0)), '#ffb52e', 'plastic'), finish(ball((0, 0, .38), (.222, .222, .02), seg=32), '#4a362a', 'matte')]; leaves, stems = [], []
    count = 11 if kind == 'broad' else 15
    for i in range(count):
        a = i * 2.39996 + rnd.uniform(-.2, .2); f = i / (count - 1); lean = .95 - f * .8; L = (.62 + f * .42 + rnd.uniform(-.05, .05)); d = Vector((math.cos(a), math.sin(a), 0)); top = Vector((0, 0, .38)) + d * L * lean * .55 + Vector((0, 0, L * (1.05 - lean * .45)))
        stems.append(tube([Vector((0, 0, .36)) + d * .04, Vector((0, 0, .38)) + d * L * lean * .2 + Vector((0, 0, L * .5)), top], [.017, .013, .01], seg=10, steps=8)); size = (.36 if kind == 'broad' else .44) * (1.1 - f * .25); wide = .5 if kind == 'broad' else .2
        nu, nv = 18, 9; vs, fs = [], []; tip = (d * (1 - f * .45) + Vector((0, 0, .32 + f * .5))).normalized(); side = Vector((-math.sin(a), math.cos(a), 0)); up = side.cross(tip) * -1; up = up if up.z > 0 else -up
        for u in range(nu + 1):
            t = u / nu; w = size * wide * (math.sin(math.pi * t ** .72) ** .8 if 0 < t < 1 else 0); p = top + tip * size * t - Vector((0, 0, 1)) * size * .55 * t * t
            for v in range(nv): s = v / (nv - 1) * 2 - 1; vs.append(p + side * w * s + up * (abs(s) ** 1.4 * w * .38 - (.012 if v == nv // 2 else 0)) + up * math.sin(t * 16) * .005 * abs(s))
        for u in range(nu):
            for v in range(nv - 1): k = u * nv + v; fs.append((k, k + 1, k + nv + 1, k + nv))
        me = bpy.data.meshes.new('leaf'); me.from_pydata(vs, [], fs); me.update(); o = add('leaf', me); so = o.modifiers.new('s', 'SOLIDIFY'); so.thickness = .011; sb = o.modifiers.new('b', 'SUBSURF'); sb.levels = 1; leaves.append(baked(o))
    dark, light = srgb('#2f7a55'), srgb('#7dbb6a'); out.append(finish(join(leaves, 'leaves'), lambda p: [dark[i] + (light[i] - dark[i]) * max(0, min(1, (p.z - .55) * 1.05)) for i in range(3)] + [1], 'plastic')); out.append(finish(join(stems, 'stems'), '#5e9a58', 'plastic'))
    for o in out: o.data.transform(Matrix.Translation(loc) @ Matrix.Scale(scale, 4))
    return out

def bench():
    """The workbench, and the tray that holds the toolbar. The keys are made apart: they move."""
    out = [finish(box((0, 0, .56), (4.4, 1.2, .1), .045, seg=7), WOOD, 'matte'), finish(box((0, .0, .4), (3.7, .1, .12), .02, seg=3), '#c99f6c', 'matte')]
    for s in (-1, 1):
        for y in (-1, 1): out.append(finish(tube([(s * 1.75, y * .2, .53), (s * 1.92, y * .5, .02)], [.07, .05], seg=28, steps=6), PETROL, 'plastic')); out.append(finish(ball((s * 1.925, y * .51, .03), (.062, .062, .03), seg=28), '#f1efe8', 'plastic'))
        out.append(finish(tube([(s * 1.83, -.33, .3), (s * 1.83, .33, .3)], .032, seg=20, steps=3), PETROL, 'plastic'))
    return out

def tray():
    return [finish(box((0, 0, 0), (3.94, .84, .13), .06, seg=8), '#f1efe8', 'plastic'), finish(box((0, 0, .055), (3.72, .64, .05), .02, seg=4), '#9fb4b9', 'matte')]

def key(w, color):
    """A big soft key: a skirt, and a dished top."""
    base = box((0, 0, 0), (w, .5, .2), .085, seg=9)
    for v in base.data.vertices:
        if v.co.z > .02: k = (v.co.z - .02) / .08; v.co.x *= 1 - .035 * k; v.co.y *= 1 - .09 * k
        if v.co.z > .09: v.co.z -= .016 * max(0, 1 - (v.co.x / (w * .45)) ** 4) * max(0, 1 - (v.co.y / .19) ** 2)
    s = base.modifiers.new('s', 'SUBSURF'); s.levels = 1; return [finish(baked(base), color, 'gloss2')]

def clock():
    out = [finish(placed(lathe([(0, 0), (.42, 0), (.46, .02), (.47, .06), (.455, .1), (.42, .105), (.405, .07), (0, .068)], (0, 0, 0), 96), Euler((math.pi / 2, 0, 0)).to_matrix().to_4x4()), PETROL, 'plastic'), finish(placed(lathe([(.405, .068), (.4, .074), (0, .074)], (0, 0, 0), 96), Euler((math.pi / 2, 0, 0)).to_matrix().to_4x4()), '#fbfaf6', 'matte')]
    for i in range(12): a = i * math.pi / 6; r = .335; out.append(finish(box((math.sin(a) * r, -.078, math.cos(a) * r), (.022 if i % 3 else .034, .012, .05 if i % 3 else .085), .008, (0, a, 0), 2), '#2b363c', 'plastic'))
    return out

def rug(): # tufted: a thick round with a soft uneven edge
    o = lathe([(0, .0), (3.55, .0), (3.66, .012), (3.68, .03), (3.6, .05), (3.4, .052), (3.38, .046), (3.2, .046), (3.18, .052), (0, .052)], (0, 0, 0), 192); a, b = srgb('#2f5d68'), srgb('#e9e2d0')
    o = finish(o, lambda p: b if 3.19 < math.hypot(p.x, p.y) < 3.39 else a, 'cloth'); o.data.transform(Matrix.Diagonal((1.04, .64, 1, 1))); return [o]

def beanbag(loc, color):
    """A soft drop: wide where one sits, slumped at the back, with a dent and its seams."""
    v = Vector(loc); o = fuse([ball(v + Vector((0, -.04, .2)), (.52, .5, .21)), ball(v + Vector((0, .1, .33)), (.44, .38, .27)), ball(v + Vector((0, .2, .5)), (.32, .26, .25)), ball(v + Vector((0, .27, .68)), (.17, .15, .13))], .014, 34, 9000, factor=.8)
    for p in o.data.vertices:
        q = p.co - v; d = (q - Vector((0, -.16, .46))).length; p.co -= p.normal * .1 * max(0, 1 - d / .4) ** 2; a = math.atan2(q.x, -(q.y - .1)); p.co -= p.normal * .014 * math.exp(-((math.sin(a * 2.5)) / .1) ** 2); p.co.z = max(p.co.z, v.z)
    return [finish(o, color, 'cloth')]

def laptop():
    """Open, seen from behind by who looks at the page: the lid leans away from its owner."""
    m = Matrix.Translation((0, .15, .02)) @ Matrix.Rotation(-.3, 4, 'X'); out = [finish(box((0, 0, .011), (.52, .34, .02), .009, seg=4), '#c9d3d6', 'metal'), finish(box((0, .03, .0225), (.44, .15, .004), .002, seg=2), '#2b363c', 'matte'), finish(box((0, -.105, .0225), (.16, .09, .003), .001, seg=2), '#b4c0c4', 'matte')]
    out += [finish(placed(box((0, 0, .17), (.52, .016, .34), .0079, seg=4), m), '#c9d3d6', 'metal'), finish(placed(box((0, -.0085, .172), (.48, .003, .3), .001, seg=2), m), '#9be8ff', 'glow'), finish(placed(tube([(0, .006, .17), (0, .011, .17)], .045, seg=40, steps=2), m), '#ffb52e', 'plastic')]; return out

def shelf():
    """Low, along the wall, with books that nobody put back in order."""
    rnd = random.Random(4); w, h, d = 2.3, 1.02, .4; out = [finish(box((0, 0, z), (w, d, .05), .018, seg=4), WOOD, 'matte') for z in (.12, .56, h)] + [finish(box((x, 0, .57), (.05, d, .92), .018, seg=4), WOOD, 'matte') for x in (-w / 2 + .025, 0, w / 2 - .025)] + [finish(box((0, d / 2 - .02, .57), (w - .06, .02, .9), .004, seg=2), '#cfa675', 'matte')]
    out += [finish(tube([(s * .95, y, .1), (s * 1.0, y * 1.1, .015)], [.03, .02], seg=16, steps=3), PETROL, 'plastic') for s in (-1, 1) for y in (-.13, .13)]
    for x0, z in ((-1.1, .145), (.05, .145), (-1.1, .585), (.05, .585)):
        x = x0; end = x0 + rnd.uniform(.62, .98)
        while x < end:
            t = rnd.uniform(.045, .08); tall = rnd.uniform(.25, .36); c = rnd.choice(('#d2577e', '#3a7cb8', '#4f9d86', '#ffb52e', '#efe7d6', '#2f5d68', '#c9705c', '#7d97a5')); lean = .16 if x + t >= end and rnd.random() < .8 else 0; b = box((0, 0, tall / 2), (t - .004, .26, tall), .009, seg=3); m = Matrix.Translation((x + t / 2 + (.02 if lean else 0), -.03, z + (.004 if lean else 0))) @ Matrix.Rotation(-lean, 4, 'Y'); out.append(finish(placed(b, m), c, 'plastic')); out.append(finish(placed(box((0, -.129, tall * .78), (t - .002, .006, .02), .001, seg=2), m), '#fbf4e2', 'matte')); x += t
    return out

def zzz():
    out = []
    for i, (x, z, k) in enumerate(((0, 0, .6), (.17, .2, .8), (.38, .46, 1.05))): o = finish(tube([(x - .06 * k, 0, z + .07 * k), (x + .06 * k, 0, z + .07 * k), (x + .06 * k, 0, z + .069 * k), (x - .06 * k, 0, z - .069 * k), (x - .06 * k, 0, z - .07 * k), (x + .06 * k, 0, z - .07 * k)], .021 * k, seg=14, steps=5), '#cfe0f2', 'plastic'); o['part'] = f'z{i}'; out.append(o)
    return out

MATS['gloss2'] = dict(rough=.3, coat=.6)

if __name__ == '__main__':
    import sys
    reset(); what = sys.argv[1]
    def move(objs, m):
        for o in objs:
            if o.get('part') in ('joy', 'oh', 'joyeye', 'oheye', 'sleepeye'): bpy.data.objects.remove(o)
            else: o.data.transform(m)
    T = Matrix.Translation
    if what == 'cast':
        move(robot(), T((-.75, 0, 0))); move(relay(), T((.35, .3, 0))); move(cat(), T((.35, .32, 1.2))); move(paddle(), T((1.3, 0, .35))); move(duck((0, 0, 0)), T((-1.35, -.2, 0)) @ Matrix.Scale(2, 4)); view = dict(size=(1100, 900), at=(.1, 0, .75), dist=5.4, height=1.3, turn=-16, lens=62)
    else:
        for f in (desk(), monitor(), keyboard(), mug((-.6, -.1, .85), '#d2577e'), duck((.62, -.18, .85)), desk_lamp((.72, .2, .85))): move(f, T((0, .4, 0)))
        move(plant((0, 0, 0), 1.15), T((-1.75, .7, 0))); move(beanbag((0, 0, 0), '#d2577e'), T((1.75, .2, 0))); move(clock(), T((1.6, 1.4, 1.8))); view = dict(size=(1200, 900), at=(0, .3, .8), dist=6.6, height=1.9, turn=-14, lens=56)
    print(what, 'triangles', sum(len(p.vertices) - 2 for o in bpy.data.objects for p in o.data.polygons)); studio(samples=24, out=sys.argv[2], **view)
