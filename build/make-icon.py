"""
生成 MySSH 应用图标。

直接绘制，不走 SVG 解析（环境里没有 cairosvg 之类的库）。
配色和 TUI 主题一致：深绿黑底 + 亮绿终端符号。

输出：
  build/appicon.png        1024×1024，Wails 打包用
  build/windows/icon.ico   多尺寸 ICO，exe 图标
  build/appicon-256.png    预览用
"""

from PIL import Image, ImageDraw, ImageFilter
import os
import math

OUT_DIR = os.path.dirname(os.path.abspath(__file__))

# TUI 主题配色
BG_TOP = (20, 26, 20)
BG_BOT = (8, 10, 8)
GREEN_BRIGHT = (165, 243, 160)
GREEN = (126, 231, 135)
GREEN_DARK = (63, 191, 88)
BORDER = (126, 231, 135, 87)  # 0.34 alpha


def rounded_mask(size, radius):
    """圆角矩形遮罩，抗锯齿用 4x 超采样"""
    scale = 4
    big = Image.new("L", (size * scale, size * scale), 0)
    d = ImageDraw.Draw(big)
    d.rounded_rectangle(
        [0, 0, size * scale - 1, size * scale - 1],
        radius=radius * scale,
        fill=255,
    )
    return big.resize((size, size), Image.LANCZOS)


def vertical_gradient(size, top, bottom):
    """竖直线性渐变"""
    img = Image.new("RGB", (1, size))
    d = ImageDraw.Draw(img)
    for y in range(size):
        t = y / max(size - 1, 1)
        d.point((0, y), tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3)))
    return img.resize((size, size), Image.NEAREST)


def draw_icon(size):
    """绘制一个 size×size 的图标"""
    # 超采样 4 倍再缩小，边缘更干净
    ss = 4
    S = size * ss
    canvas = Image.new("RGBA", (S, S), (0, 0, 0, 0))

    # 圆角底 + 渐变
    radius = int(S * 0.203)  # 52/256
    mask = rounded_mask(S, radius)
    bg = vertical_gradient(S, BG_TOP, BG_BOT).convert("RGBA")
    canvas.paste(bg, (0, 0), mask)

    # CRT 扫描线
    scan = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    sd = ImageDraw.Draw(scan)
    line_h = max(1, int(S * 0.008))
    gap = int(S * 0.078)
    y = int(S * 0.10)
    while y < S:
        sd.rectangle([0, y, S, y + line_h], fill=(126, 231, 135, 41))
        y += gap
    canvas = Image.alpha_composite(canvas, Image.composite(scan, Image.new("RGBA", (S, S), (0, 0, 0, 0)), mask))

    # 内边框
    border = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    bd = ImageDraw.Draw(border)
    bw = max(1, int(S * 0.008))
    bd.rounded_rectangle(
        [bw, bw, S - bw - 1, S - bw - 1],
        radius=radius,
        outline=BORDER,
        width=bw,
    )
    canvas = Image.alpha_composite(canvas, border)

    # 终端符号 >_
    glyph = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glyph)

    stroke = int(S * 0.066)  # 17/256
    # ">" 折线：顶点 (66,84) → (120,128) → (66,172)
    pts = [
        (int(S * 0.258), int(S * 0.328)),
        (int(S * 0.469), int(S * 0.5)),
        (int(S * 0.258), int(S * 0.672)),
    ]
    gd.line(pts, fill=GREEN, width=stroke, joint="curve")
    # 圆头
    r = stroke // 2
    for p in (pts[0], pts[2]):
        gd.ellipse([p[0] - r, p[1] - r, p[0] + r, p[1] + r], fill=GREEN)
    # 中间的关节也补圆
    gd.ellipse([pts[1][0] - r, pts[1][1] - r, pts[1][0] + r, pts[1][1] + r], fill=GREEN)

    # "_" 横条：x 136..194, y 155..172
    bar = [
        int(S * 0.531),
        int(S * 0.605),
        int(S * 0.758),
        int(S * 0.672),
    ]
    bar_r = int((bar[3] - bar[1]) / 2)
    gd.rounded_rectangle(bar, radius=bar_r, fill=GREEN)

    # 发光：模糊一份叠在下面
    glow = glyph.filter(ImageFilter.GaussianBlur(radius=S * 0.028))
    canvas = Image.alpha_composite(canvas, glow)
    canvas = Image.alpha_composite(canvas, glyph)

    # 顶部高光
    hl = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    hd = ImageDraw.Draw(hl)
    hd.rounded_rectangle([0, 0, S, int(S * 0.34)], radius=radius, fill=(255, 255, 255, 7))
    canvas = Image.alpha_composite(canvas, Image.composite(hl, Image.new("RGBA", (S, S), (0, 0, 0, 0)), mask))

    return canvas.resize((size, size), Image.LANCZOS)


def main():
    # Wails 需要 1024×1024 的 appicon.png
    big = draw_icon(1024)
    p1 = os.path.join(OUT_DIR, "appicon.png")
    big.save(p1, "PNG")
    print(f"生成 {p1}  ({os.path.getsize(p1) // 1024} KB)")

    # 预览用 256
    p2 = os.path.join(OUT_DIR, "appicon-256.png")
    draw_icon(256).save(p2, "PNG")
    print(f"生成 {p2}")

    # ICO：Windows 常用多尺寸
    ico_path = os.path.join(OUT_DIR, "windows", "icon.ico")
    os.makedirs(os.path.dirname(ico_path), exist_ok=True)
    sizes = [16, 24, 32, 48, 64, 128, 256]
    images = [draw_icon(s) for s in sizes]
    """
    Pillow 的 ICO 保存：必须用 images[0].save(sizes=...)，
    且 append_images 里的图像尺寸要在 sizes 列表里。
    之前只出 16×16 是因为 sizes 参数和实际图像没对上。
    """
    images[-1].save(
        ico_path,
        format="ICO",
        sizes=[(s, s) for s in sizes],
        append_images=images[:-1],
    )
    print(f"生成 {ico_path}  ({os.path.getsize(ico_path) // 1024} KB)")


if __name__ == "__main__":
    main()
