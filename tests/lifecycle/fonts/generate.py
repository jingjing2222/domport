"""Regenerate our own three-glyph fixture with fonttools 4.62.1 and brotli 1.2.0."""
from pathlib import Path
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.ttGlyphPen import TTGlyphPen

builder = FontBuilder(1000, isTTF=True)
builder.font.recalcTimestamp = False
builder.font["head"].created = builder.font["head"].modified = 3786912000
names = [".notdef", "space", "I"]
builder.setupGlyphOrder(names)
builder.setupCharacterMap({32: "space", 73: "I"})
glyphs = {}
for name in names:
    pen = TTGlyphPen(None)
    if name == "I":
        pen.moveTo((100, 0))
        pen.lineTo((100, 800))
        pen.lineTo((900, 800))
        pen.lineTo((900, 0))
        pen.closePath()
    glyphs[name] = pen.glyph()
builder.setupGlyf(glyphs)
builder.setupHorizontalMetrics({name: (1000, 100 if name == "I" else 0) for name in names})
builder.setupHorizontalHeader(ascent=800, descent=-200)
builder.setupNameTable({
    "familyName": "Domport Test Square",
    "styleName": "Regular",
    "psName": "DomportTestSquare",
    "fullName": "Domport Test Square"
})
builder.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200)
builder.setupPost()
for flavor in (None, "woff", "woff2"):
    builder.font.flavor = flavor
    builder.save(Path(__file__).with_name("square." + (flavor or "ttf")))
