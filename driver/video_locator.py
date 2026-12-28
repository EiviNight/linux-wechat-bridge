"""In-memory, crop-relative video location. No GUI, file I/O or logging."""
import math
import re

from PIL import Image, ImageChops, ImageOps


def _triangles(image):
    # A filled, right-facing white triangle has a straight left edge and
    # symmetric, progressively shorter runs above and below its widest row.
    r, g, b = image.split()
    mask = ImageChops.darker(ImageChops.darker(r, g), b).point(
        [int(i >= 222) for i in range(256)])
    data = mask.tobytes()
    stride = image.width
    runs = re.compile(rb'(?<=\x00)\x01{7,32}(?=\x00)')
    seen = []
    for match in runs.finditer(data):
        y, x = divmod(match.start(), stride)
        w = match.end() - match.start()
        if min(x, stride-x-w, y, image.height-y) < max(15, w):
            continue
        if any(abs(x-a) <= 2 and abs(y-b) <= 4 for a, b, _ in seen):
            continue
        def width(dy):
            start = (y+dy)*stride + x
            if data[start-2] or not data[start+1]:
                return 0
            return data.find(b'\0', start+1, start+w+4) - start
        if not all(0.25*w <= width(sign*round(.32*w)) <= .85*w
                   and width(sign*round(.8*w)) == 0 for sign in (-1, 1)):
            continue
        if max(width(-1), width(1)) > w+1:
            continue
        # The widest row can span several pixels.
        bottom = top = y
        while top > 0 and y-top < w and data[(top-1)*stride+x+1]:
            top -= 1
        while bottom+1 < image.height and bottom-y < w and data[(bottom+1)*stride+x+1]:
            bottom += 1
        seen.append((x, (top+bottom)//2, w))
        if len(seen) > 12:
            return []
    return [(x + round(.30*w), y, w) for x, y, w in seen]


_RAYS = [(math.cos(i*math.pi/16), math.sin(i*math.pi/16)) for i in range(32)]


def _controls(image):
    pixels = image.load()
    for x, y, width in _triangles(image):
        # Require a circular surround as independent evidence. Support both
        # a light outline and a translucent dark disc on a lighter frame.
        limit = min(42, x-1, y-1, image.width-x-2, image.height-y-2, 3*width)
        def ring(radius):
            return [min(pixels[x+round(dx*radius), y+round(dy*radius)]) for dx, dy in _RAYS]
        inner = ring(round(.82*width))
        if sum(v < 195 for v in inner) < 26:
            continue
        for radius in range(max(10, width), limit-1):
            a, b = ring(radius), ring(radius+1)
            rim = sum(max(u, v) > 200 for u, v in zip(a, b))
            edge = sum(v-u >= 35 for u, v in zip(ring(radius-2), ring(radius+2)))
            if rim >= 28 or edge >= 25:
                yield x, y, radius
                break


def _matches(image, cover, control):
    x, y, radius = control
    # Sample around the occluded centre, rounded corners and duration label.
    resample = getattr(Image, 'Resampling', Image).BILINEAR
    ref = cover.resize((24, 24), resample)
    samples = [(i, j) for j in range(1, 23) for i in range(1, 23)
               if not (i > 11 and j > 18)]
    ratio = max(cover.size)
    near = []
    for side in range(88, min(400, max(image.size))+1, 4):
        w, h = (round(side*n/ratio) for n in cover.size)
        if min(w, h) < max(64, 2*radius+16):
            continue
        points = [(i, j) for i, j in samples
                  if ((i-11.5)*w)**2 + ((j-11.5)*h)**2 > ((radius+6)*24)**2]
        if len(points) < 210:
            continue
        colors = [ref.getpixel(p) for p in points]
        if max(max(c)-min(c) for c in zip(*colors)) < 65:
            continue
        # Require substantial variation away from the icon, not just a
        # single line or a few compression artefacts on a flat background.
        if max(_spread(c) for c in zip(*colors)) < 15:
            continue
        for dx in (-2, 0, 2):
            for dy in (-2, 0, 2):
                left, top = x+dx-w//2, y+dy-h//2
                if min(left, top, image.width-left-w, image.height-top-h) < 2:
                    continue
                patch = image.resize((24, 24), resample, (left, top, left+w, top+h))
                diff = ImageChops.difference(ref, patch).load()
                errors = [max(diff[p]) for p in points]
                if sum(errors) <= 17*len(points) and sum(e > 39 for e in errors) < .08*len(points):
                    near.append(side)
    # Multiple quite different scales imply an insufficiently specific cover.
    return bool(near) and max(near) <= 1.20*min(near)


def _download_rim(pixels, x, y):
    # Antialiasing moves the peak between radii. Require a thin ridge,
    # not just a dark disc against a bright background.
    peaks = []
    thin = 0
    for dx, dy in _RAYS:
        def sample(r):
            return pixels[x+round(dx*r), y+round(dy*r)]
        if any(sample(r) >= 160 for r in range(10, 16)):
            return False
        rim = [sample(r) for r in range(16, 20)]
        peak = max(rim)
        peaks.append(peak)
        if peak >= 155 and sum(v >= 155 for v in rim) <= 2:
            outside = rim[rim.index(peak)+1:] + [sample(20)]
            if peak-min(outside) >= 20:
                thin += 1
    return thin >= 16 and all(sum(v >= level for v in peaks) >= count
                              for level, count in ((155, 28), (190, 23), (205, 20)))


def _downloads(image):
    # The 1 px stem ends at the midpoint of the 11 px shoulder. The last
    # two pixels of the tip may straddle the axis in either direction.
    r, g, b = image.split()
    light = ImageChops.darker(r, ImageChops.darker(g, b))
    data = light.point([int(v >= 222) for v in range(256)]).tobytes()
    pixels = light.load()
    stride = image.width
    stem = b'\0'*6 + b'\1' + b'\0'*6
    for m in re.finditer(rb'(?<=\x00)\x01{11}(?=\x00)', data):
        y, x = divmod(m.start()+5, stride)
        if min(x, y, stride-1-x, image.height-1-y) < 20:
            continue
        def row(dy):
            i = m.start()-1 + dy*stride
            return data[i:i+13]
        if not all(row(d) == stem for d in range(-9, 0)):
            continue
        if not all(row(d) == (b'\1'*n).center(13, b'\0')
                   for d, n in enumerate((9, 7, 5, 3), 1)):
            continue
        if row(5).strip(b'\0') != b'\1\1' or not row(5)[6] or any(row(6)):
            continue
        if _download_rim(pixels, x, y):
            yield x, y


def _download_box(image, cover, point):
    # Locate four independent transitions, not the best of many cover fits.
    # Each edge needs two exposed chat-background lines and a contrasting
    # first line inside. Ignore rounded corners, the tail and duration.
    w, h = (round(258*n/max(cover.size)) for n in cover.size)
    x, y = point
    pixels = image.load()
    if min(x-w//3, y-h//3, image.width-x-w//3, image.height-y-h//3) < 1:
        return None

    def edge(horizontal, sign):
        centre, span, length, limit = ((y, h, w, image.height) if horizontal else
                                       (x, w, h, image.width))
        offsets = range(-(length//3), length//3, 2)
        def line(i):
            return [pixels[x+d, i] if horizontal else pixels[i, y+d] for d in offsets]
        found = None
        for distance in range(span//2-5, span//2+6):
            i = centre + sign*distance
            if not 2 <= i < limit-2:
                continue
            outer = line(i+sign) + line(i+2*sign)
            bg = sorted(g for _, g, _ in outer)[len(outer)//2]
            if bg < 225:
                continue
            def delta(c):
                return max(abs(v-bg) for v in c)
            if (sum(delta(c) <= 5 for c in outer) >= .92*len(outer)
                    and sum(delta(c) >= 12 for c in line(i)) >= .65*len(offsets)):
                if found is not None:
                    return None
                found = i + int(sign > 0), bg
        return found

    edges = [edge(axis, sign) for axis in (False, True) for sign in (-1, 1)]
    if None in edges:
        return None
    (left, right, top, bottom), backgrounds = zip(*edges)
    if max(backgrounds)-min(backgrounds) > 5:
        return None
    width, height = right-left, bottom-top
    if (abs(left+right-2*x) > 2 or abs(top+bottom-2*y) > 2
            or abs(max(width, height)-258) > 3
            or abs(width*cover.height-height*cover.width) > 2*max(cover.size)):
        return None
    return left, top, right, bottom


def _embedded_arrow(image):
    # Reject the glyph even after JPEG/resampling has softened its strokes
    # or removed the rim. Compare stem and shoulder with their dark flanks.
    cx, cy = image.width//2, image.height//2
    pixels = image.convert('L').load()
    for x in range(cx-3, cx+4):
        for y in range(cy-3, cy+4):
            if sum(pixels[x, j] - max(pixels[x-4, j], pixels[x+4, j]) >= 55
                   for j in range(y-8, y)) < 6:
                continue
            if sum(pixels[x+i, y] - max(pixels[x-8, y], pixels[x+8, y]) >= 55
                   for i in range(-4, 5)) >= 7:
                return True
    return False


def _download_matches(image, cover, point, centre):
    box = _download_box(image, cover, point)
    if not box:
        return False
    patch = image.crop(box)
    if _embedded_arrow(centre) or _embedded_arrow(cover.resize(patch.size)):
        return False
    w, h = patch.size
    points = [(i, j) for j in range(1, 23) for i in range(1, 23)
              if not (i > 11 and j > 18)
              and ((i-11.5)*w)**2 + ((j-11.5)*h)**2 > (30*24)**2]
    ref = cover.resize((24, 24))
    luma = ref.convert('L').load()
    if _spread([luma[p] for p in points]) < 15:
        return False
    diff = ImageChops.difference(ref, patch.resize((24, 24))).load()
    errors = [max(diff[p]) for p in points]
    return sum(errors) <= 6*len(points) and sum(e > 39 for e in errors) < .01*len(points)


def locate_video(chat_image, cover_image):
    """Return (x, y) inside the supplied chat crop, or None on uncertainty."""
    if (not all(isinstance(im, Image.Image) for im in (chat_image, cover_image))
            or max(chat_image.size) > 1600 or math.prod(chat_image.size) > 1200000
            or min(chat_image.size) < 64 or min(cover_image.size) < 40
            or math.prod(cover_image.size) > 4000000
            or max(cover_image.size) > 3*min(cover_image.size)):
        return None
    image, cover = chat_image.convert('RGB'), cover_image.convert('RGB')
    controls = list(_controls(image))
    downloads = list(_downloads(image))
    if len(controls) + len(downloads) != 1:
        return None
    # A play symbol already baked into the source is not evidence of a
    # clickable widget. Inspect only the centre of the original.
    cx, cy = cover.width//2, cover.height//2
    centre = cover.crop((cx-64, cy-64, cx+64, cy+64))
    if any(abs(a-64) < 6 and abs(b-64) < 6 for a, b, _ in _controls(centre)):
        return None
    if downloads:
        point = downloads[0]
        return point if _download_matches(image, cover, point, centre) else None
    x, y, _ = controls[0]
    if not _matches(image, cover, controls[0]):
        return None
    return x, y


def _spread(values):
    mean = sum(values)/len(values)
    return sum(abs(v-mean) for v in values)/len(values)


_GRID_X = (36, 166, 295, 424)
_GRID_POINTS = [(i, j) for i in range(1, 31) for j in range(1, 21)
                if not (10 <= i <= 21 and j >= 10)]


def _video_badge(tile):
    # 4.1.13.29 uses a hollow camera and an outlined lens. Match the
    # individual strokes, dark interior and separate duration together.
    r, g, b = tile.crop((0, 94, 96, 120)).split()
    light = ImageChops.darker(r, ImageChops.darker(g, b)).load()
    for x in range(8, 13):
        for y in range(2, 7):
            def white(i, j):
                return light[x+i, y+j] >= 190
            if any(sum(white(i, j) for i in range(1, 15)) < 10 for j in (0, 12)):
                continue
            if any(sum(white(i, j) for j in range(1, 12)) < 8 for i in (0, 15)):
                continue
            if sum(white(i, j) for i in range(3, 13) for j in range(3, 10)) > 15:
                continue
            if sum(white(21, j) for j in range(2, 11)) < 6:
                continue
            def diagonal(sign):
                return sum(any(white(i, 6+sign*(i-15)+d) for d in (-1, 0, 1))
                           for i in range(16, 21))
            if min(diagonal(1), diagonal(-1)) < 4:
                continue
            digits = [sum(light[x+i, y+j] >= 175 for j in range(-2, 16))
                      for i in range(26, 70)]
            if 10 <= sum(bool(n) for n in digits) <= 41 and sum(digits) >= 30:
                return True
    return False


def _grid_scan(window, cover):
    """A clean miss permits another verified page. Ambiguity stops the scan."""
    if (not all(isinstance(im, Image.Image) for im in (window, cover))
            or window.size != (584, 750) or min(cover.size) < 40 or
            math.prod(cover.size) > 4000000 or max(cover.size) > 3*min(cover.size)):
        return None, False
    window = window.convert('RGB')
    fitted = ImageOps.fit(cover.convert('RGB'), (125, 125))
    if _video_badge(fitted):
        return None, False
    ref = fitted.resize((32, 32))
    colors = [ref.getpixel(p) for p in _GRID_POINTS]
    if max(_spread(c) for c in zip(*colors)) < 15:
        return None, False
    data = window.crop((30, 170, 554, 750)).convert('L').point(
        [int(i < 241) for i in range(256)]).tobytes()
    rows = bytes(int(data[i:i+524].count(1) > 60) for i in range(0, len(data), 524))
    hits = []
    complete_rows = 0
    for row in re.finditer(rb'\x01+', rows):
        if not 119 <= row.end()-row.start() <= 127:
            continue
        complete_rows += 1
        for x in _GRID_X:
            def score(y):
                tile = window.crop((x, y, x+125, y+125)).resize((32, 32))
                diff = ImageChops.difference(ref, tile).load()
                error = [sum(diff[p])/3 for p in _GRID_POINTS]
                return sum(error)/len(error), sum(e > 32 for e in error), y
            start = 170+row.start()
            error, outliers, y = min(score(y) for y in range(max(170, start-6), min(626, start+3)))
            if error < 13:
                hits.append((error, outliers, x, y))
    if not hits:
        return None, complete_rows > 0
    if len(hits) == 1:
        error, outliers, x, y = hits[0]
        if (error <= 6 and outliers < len(_GRID_POINTS)*.04 and
                _video_badge(window.crop((x, y, x+125, y+125)))):
            return (x+62, y+62), False
    return None, False


def locate_grid(history_window, cover_image):
    """Return (x, y) relative to the full 584x750 history window, or None."""
    return _grid_scan(history_window, cover_image)[0]
