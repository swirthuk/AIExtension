"""Generate the Mini AI icon set (run once; outputs to icons/)."""

from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "icons"
SIZES = (16, 32, 48, 128)
SCALE = 8

START = (99, 102, 241)   # indigo
END = (139, 92, 246)     # violet


def rounded_mask(size: int, radius: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    return mask


def gradient(size: int) -> Image.Image:
    img = Image.new("RGB", (size, size))
    pixels = img.load()
    for y in range(size):
        for x in range(size):
            t = (x + y) / (2 * (size - 1))
            pixels[x, y] = tuple(round(START[i] + (END[i] - START[i]) * t) for i in range(3))
    return img


def check_points(size: int):
    s = size / 100.0
    return [
        (26 * s, 52 * s),
        (43 * s, 69 * s),
        (75 * s, 33 * s),
    ]


def spark_points(size: int):
    s = size / 100.0
    return [
        (74 * s, 68 * s),
        (78 * s, 79 * s),
        (89 * s, 83 * s),
        (78 * s, 87 * s),
        (74 * s, 98 * s),
        (70 * s, 87 * s),
        (59 * s, 83 * s),
        (70 * s, 79 * s),
    ]


def render(size: int) -> Image.Image:
    big = size * SCALE
    base = gradient(big).convert("RGBA")
    base.putalpha(rounded_mask(big, int(big * 0.24)))

    draw = ImageDraw.Draw(base)
    draw.line(check_points(big), fill=(255, 255, 255, 255), width=max(2, int(big * 0.085)), joint="curve")
    draw.polygon(spark_points(big), fill=(255, 255, 255, 235))

    return base.resize((size, size), Image.LANCZOS)


def main() -> None:
    OUT.mkdir(exist_ok=True)
    for size in SIZES:
        render(size).save(OUT / f"icon{size}.png")
    print("icons written:", ", ".join(f"icon{s}.png" for s in SIZES))


if __name__ == "__main__":
    main()
