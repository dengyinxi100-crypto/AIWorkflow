"""
生成 AIWorkflow 应用图标（纯矢量构造，不使用任何外部图片像素）。

配色：橙色切角底板 #FF7849 + 黑色 A + 白色 w（#F8F8F8）。
字形为斜体连笔「Aw」：A 的左腿与横杠为黑色，A 的右腿与 W 的笔画共用，
这部分与 W 一起为白色；全部由下面的多边形顶点定义，缩放到任意尺寸都不会糊。

用法：
    python scripts/make-icon.py
产物：
    build/icon.png   (1024x1024，供预览与文档使用)
    build/icon.ico   (16/24/32/48/64/128/256，供 Windows 与 electron-builder 使用)
"""

from pathlib import Path
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "build"
OUT.mkdir(exist_ok=True)

# ---------------------------------------------------------------- 配色
PLATE = (255, 120, 73, 255)   # 橙色底板
INK = (0, 0, 0, 255)          # A 的黑色笔画：小尺寸下边缘更实
WHITE = (248, 248, 248, 255)  # A 的右腿 + W 的白色笔画（#F8F8F8，避免纯白过亮）

# ---------------------------------------------------------------- 画布与底板
SIZE = 1024          # 输出边长
MARGIN = 40          # 底板四周留白（收紧后同样画布下字形更大、更清晰）
CHAMFER = 165        # 右上角、左下角切角边长
SUPERSAMPLE = 4      # 超采样倍数，用于抗锯齿
SMALL_SIZE_BOOST = 1.03  # <=32px 时字形再放大 3%，补偿笔画过细

# ---------------------------------------------------------------- 字形定义
# 坐标取自目标字形的矢量轮廓，原点为字形包围盒左上角，单位为「字形单位」。
# 包围盒 388 x 236。
GLYPH_W = 388
GLYPH_H = 236

# 部件一：A 的左腿（一根斜向平行四边形笔画）
PART_LEFT_LEG = [
    (105, 0),
    (138, 0),
    (33, 236),
    (0, 236),
]

# 部件二：A 的横杠（黑色）
PART_BAR = [
    (153, 140),
    (89, 141),
    (110, 166),
    (162, 167),
]

# 部件三：A 的右腿 + W 三个笔画（白色）
# 与原来的 PART_MAIN 是同一块形状，只是把横杠拆出来单独上色；
# 线条大小、位置和整体轮廓都没有变。
PART_W = [
    (131, 71),    # A 右腿顶端左侧
    (164, 71),    # A 右腿顶端右侧
    (204, 196),   # 第 1 个 V 形缺口底部
    (237, 112),   # W 中峰顶端左侧
    (280, 113),   # W 中峰顶端右侧
    (312, 189),   # 第 3 个 V 形缺口底部（左）
    (316, 194),   # 第 3 个 V 形缺口底部（右）
    (353, 98),    # W 末笔顶端左侧
    (388, 97),    # W 末笔顶端右侧
    (334, 236),   # 末笔底端右侧
    (299, 236),   # 末笔底端左侧
    (256, 140),   # W 中峰内侧尖顶
    (219, 235),   # 第一个底部尖端右侧
    (184, 236),   # 第一个底部尖端左侧
    (162, 167),   # 横杠右端与白色笔画交汇
    (153, 140),   # 横杠右上沿
]

BLACK_PARTS = [PART_LEFT_LEG, PART_BAR]
WHITE_PARTS = [PART_W]

# 字形在 1024 画布上的目标宽度（包围盒水平居中、垂直居中）
GLYPH_TARGET_W = 660


def build_polygons(glyph_target_w=GLYPH_TARGET_W):
    """把字形单位换算到画布坐标，并生成底板多边形。"""
    scale = glyph_target_w / GLYPH_W
    gw = GLYPH_W * scale
    gh = GLYPH_H * scale
    ox = (SIZE - gw) / 2
    oy = (SIZE - gh) / 2

    glyph = [[(ox + x * scale, oy + y * scale) for (x, y) in part] for part in BLACK_PARTS + WHITE_PARTS]

    x0, y0 = MARGIN, MARGIN
    x1, y1 = SIZE - MARGIN, SIZE - MARGIN
    plate = [
        (x0, y0),
        (x1 - CHAMFER, y0),
        (x1, y0 + CHAMFER),
        (x1, y1),
        (x0 + CHAMFER, y1),
        (x0, y1 - CHAMFER),
    ]
    return plate, glyph


def render(size, glyph_scale=1.0):
    """渲染指定边长的图标，返回 RGBA Image。"""
    plate, glyph = build_polygons(GLYPH_TARGET_W * glyph_scale)
    k = size / SIZE
    ss = size * SUPERSAMPLE

    big = Image.new("RGBA", (ss, ss), (0, 0, 0, 0))
    draw = ImageDraw.Draw(big)

    def tx(points):
        return [(x * k * SUPERSAMPLE, y * k * SUPERSAMPLE) for (x, y) in points]

    draw.polygon(tx(plate), fill=PLATE)
    # 先白后黑：让 A 的横杠在黑白交界处保持清晰
    for part in glyph[len(BLACK_PARTS):]:
        draw.polygon(tx(part), fill=WHITE)
    for part in glyph[:len(BLACK_PARTS)]:
        draw.polygon(tx(part), fill=INK)

    return big.resize((size, size), Image.LANCZOS)


def main():
    png = OUT / "icon.png"
    render(SIZE).save(png)

    ico = OUT / "icon.ico"
    sizes = [16, 24, 32, 48, 64, 128, 256]
    frames = [
        render(s, SMALL_SIZE_BOOST if s <= 32 else 1.0)
        for s in sizes
    ]
    # append_images 必须显式带上各尺寸帧，否则 Pillow 会把 256 图缩小成所有小图
    frames[-1].save(
        ico,
        format="ICO",
        sizes=[(s, s) for s in sizes],
        append_images=frames[:-1],
    )

    print(f"已生成：{png}")
    print(f"已生成：{ico}（尺寸 {sizes}）")


if __name__ == "__main__":
    main()


