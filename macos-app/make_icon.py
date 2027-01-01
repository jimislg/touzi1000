# 生成 app 图标：深色圆角底 + 上涨折线（红涨）+ ¥ 徽章
from PIL import Image, ImageDraw
import os

S = 1024
img = Image.new('RGBA', (S, S), (0, 0, 0, 0))

# 垂直渐变背景
grad = Image.new('RGBA', (S, S))
gd = ImageDraw.Draw(grad)
top, bot = (30, 34, 46), (54, 62, 84)
for y in range(S):
    t = y / S
    gd.line([(0, y), (S, y)], fill=tuple(int(top[i]+(bot[i]-top[i])*t) for i in range(3))+(255,))

mask = Image.new('L', (S, S), 0)
ImageDraw.Draw(mask).rounded_rectangle([64, 64, S-64, S-64], radius=190, fill=255)
img = Image.composite(grad, img, mask)

d = ImageDraw.Draw(img)

# 上涨折线（红涨，中国习惯）
pts = [(180, 700), (320, 550), (450, 610), (590, 410), (730, 470), (850, 280)]
d.line(pts, fill=(236, 72, 72, 255), width=30, joint='curve')
for p in pts:
    r = 20
    d.ellipse([p[0]-r, p[1]-r, p[0]+r, p[1]+r], fill=(236, 72, 72, 255))

# ¥ 徽章
d.rounded_rectangle([600, 620, 880, 900], radius=64, fill=(236, 72, 72, 255))
cx, cy = 740, 760
w = 20
d.line([(cx-50, cy-60), (cx, cy+14)], fill=(255, 255, 255, 255), width=w)
d.line([(cx+50, cy-60), (cx, cy+14)], fill=(255, 255, 255, 255), width=w)
for dy in (26, 66):
    d.line([(cx-54, cy+dy), (cx+54, cy+dy)], fill=(255, 255, 255, 255), width=w)

# 输出全套 iconset 尺寸
os.makedirs("icons.iconset", exist_ok=True)
sizes = [16, 32, 64, 128, 256, 512, 1024]
for s in sizes:
    im = img.resize((s, s), Image.LANCZOS)
    im.save(f'icons.iconset/icon_{s}x{s}.png')
    if s <= 512:
        im.save(f'icons.iconset/icon_{s}x{s}@2x.png')
print('icons OK')
