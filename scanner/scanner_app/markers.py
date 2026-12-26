"""The printed marker disc and scale card.

World frame: millimetres, origin at the disc centre, +Z up. The markers give every
turntable photo an exact position and give the finished model its true size.
"""
import io

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

DICT = cv2.aruco.getPredefinedDictionary(cv2.aruco.DICT_4X4_50)
DISC_D = 200.0
DISC_N, DISC_R, DISC_SIZE = 24, 84.0, 17.0
CARD_IDS = (40, 41, 42, 43)
CARD_SIZE, CARD_DX, CARD_DY = 60.0, 100.0, 150.0  # marker centre spacing
CHECK_BAR = 100.0


def _square(cx, cy, size, ang):
    """Corners in ArUco order: top-left, top-right, bottom-right, bottom-left."""
    h = size / 2
    p = np.array([[-h, h], [h, h], [h, -h], [-h, -h]])
    c, s = np.cos(ang), np.sin(ang)
    return p @ np.array([[c, s], [-s, c]]) + [cx, cy]


def disc_layout():
    out = {}
    for i in range(DISC_N):
        a = 2 * np.pi * i / DISC_N
        out[i] = _square(DISC_R * np.cos(a), DISC_R * np.sin(a), DISC_SIZE, a - np.pi / 2)
    return out


def card_layout():
    pos = [(-1, 1), (1, 1), (1, -1), (-1, -1)]
    return {i: _square(x * CARD_DX / 2, y * CARD_DY / 2, CARD_SIZE, 0)
            for i, (x, y) in zip(CARD_IDS, pos)}


def corners3d(layout, scale=1.0):
    return {i: np.c_[c * scale, np.zeros(4)] for i, c in layout.items()}


_params = cv2.aruco.DetectorParameters()
_params.cornerRefinementMethod = cv2.aruco.CORNER_REFINE_SUBPIX
_params.cornerRefinementWinSize = 4
_params.adaptiveThreshWinSizeMax = 53
_params.minMarkerPerimeterRate = 0.01
_detector = cv2.aruco.ArucoDetector(DICT, _params)


def detect(gray, ids=None):
    """Return {marker id: 4x2 pixel corners}. A marker seen twice is dropped."""
    corners, found, _ = _detector.detectMarkers(gray)
    out, dup = {}, set()
    if found is None:
        return out
    for c, i in zip(corners, np.asarray(found).ravel()):
        i = int(i)
        if ids is not None and i not in ids:
            continue
        if i in out:
            dup.add(i)
        out[i] = np.asarray(c, float).reshape(4, 2)
    return {i: c for i, c in out.items() if i not in dup}


def _paste(img, to_px, ppmm, layout):
    for i, c in layout.items():
        n = 6
        bits = cv2.aruco.generateImageMarker(DICT, i, n * 40)
        src = np.float32([[0, 0], [n * 40, 0], [n * 40, n * 40], [0, n * 40]]) - 0.5
        dst = np.float32([to_px(p) for p in c]) - 0.5
        H = cv2.getPerspectiveTransform(src, dst)
        size = (img.shape[1], img.shape[0])
        warped = cv2.warpPerspective(bits, H, size, flags=cv2.INTER_AREA, borderValue=255)
        cover = cv2.warpPerspective(np.full_like(bits, 255), H, size)
        img[cover > 127] = warped[cover > 127]


def disc_image(ppmm=10):
    """Square greyscale image of the disc. The speckle helps the scanner see the platter."""
    n = int(DISC_D * ppmm)
    img = np.full((n, n), 255, np.uint8)
    rng = np.random.default_rng(7)
    for r_mm, count in ((3.0, 260), (1.6, 900), (0.8, 2200)):
        for x, y in rng.uniform(-70, 70, (count, 2)):
            if np.hypot(x, y) + r_mm < 71:
                shade = int(rng.choice([40, 95, 150, 200, 255]))
                cv2.circle(img, (int((x + DISC_D / 2) * ppmm), int((DISC_D / 2 - y) * ppmm)),
                           int(r_mm * ppmm * rng.uniform(.6, 1)), shade, -1, cv2.LINE_AA)
    _paste(img, lambda p: ((p[0] + DISC_D / 2) * ppmm, (DISC_D / 2 - p[1]) * ppmm), ppmm, disc_layout())
    yy, xx = np.mgrid[:n, :n]
    img[np.hypot(xx - n / 2 + .5, yy - n / 2 + .5) > n / 2] = 255
    return img


def _sheet(paper, dpi, body, title):
    w, h = {"letter": (215.9, 279.4), "a4": (210.0, 297.0)}[paper]
    pp = dpi / 25.4
    page = Image.new("L", (round(w * pp), round(h * pp)), 255)
    body(page, pp, w, h)
    d = ImageDraw.Draw(page)
    x0, y = (w - CHECK_BAR) / 2, h - 24
    d.rectangle([x0 * pp, y * pp, (x0 + CHECK_BAR) * pp, (y + 3) * pp], fill=0)
    font = ImageFont.load_default(size=round(3.4 * pp))
    d.text((w / 2 * pp, (y + 5) * pp), title, fill=0, font=font, anchor="mt")
    buf = io.BytesIO()
    page.save(buf, "PDF", resolution=dpi)
    return buf.getvalue()


def disc_pdf(paper="letter", dpi=300):
    def body(page, pp, w, h):
        img = Image.fromarray(disc_image(12)).resize((round(DISC_D * pp),) * 2, Image.LANCZOS)
        x, y = (w - DISC_D) / 2 * pp, 14 * pp
        page.paste(img, (round(x), round(y)))
        ImageDraw.Draw(page).ellipse([x, y, x + DISC_D * pp, y + DISC_D * pp], outline=0, width=2)
    return _sheet(paper, dpi, body, "Print at 100% (actual size). This bar must measure 100 mm. Cut out the circle.")


def card_pdf(paper="letter", dpi=300):
    def body(page, pp, w, h):
        a = np.array(page)
        _paste(a, lambda p: ((w / 2 + p[0]) * pp, (128 - p[1]) * pp), pp, card_layout())
        page.paste(Image.fromarray(a))
    return _sheet(paper, dpi, body, "Scale card. Print at 100%. This bar must measure 100 mm. Keep it flat.")
