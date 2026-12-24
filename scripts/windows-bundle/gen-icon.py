"""Generate ZhiPane.ico from the ZhiPaneLogo SVG design in TopBar.tsx."""
import sys
from PIL import Image, ImageDraw

S = 256  # high-res base
k = S / 24.0


def px(v):
    return int(round(v * k))


img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

# rounded dark base rect x=2 y=2 w=20 h=20 rx=6, fill #18181b
d.rounded_rectangle([px(2), px(2), px(22), px(22)], radius=px(6), fill=(24, 24, 27, 255))

# card outlines: rect x=6 y=6 w=8 h=8 rx=2.5 stroke white 1.8
d.rounded_rectangle([px(6), px(6), px(14), px(14)], radius=px(2.5),
                    outline=(255, 255, 255, 235), width=max(1, px(1.8)))
# second offset card x=10 y=10 w=8 h=8 rx=2.5 stroke white 0.45
d.rounded_rectangle([px(10), px(10), px(18), px(18)], radius=px(2.5),
                    outline=(255, 255, 255, 115), width=max(1, px(1.8)))

# green node circle cx=12 cy=12 r=2 fill #10b981
d.ellipse([px(10), px(10), px(14), px(14)], fill=(16, 185, 129, 255))

out = sys.argv[1] if len(sys.argv) > 1 else "ZhiPane.ico"
sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
img.save(out, format="ICO", sizes=sizes)
print("generated", out, "sizes", sizes)
