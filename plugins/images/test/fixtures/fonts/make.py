#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Author-only: create the two small original workspace-font fixtures (FontTools 4.61.1)."""

from pathlib import Path

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.t2CharStringPen import T2CharStringPen
from fontTools.pens.ttGlyphPen import TTGlyphPen

HERE = Path(__file__).parent
GLYPHS = [".notdef", "space", "H"]
# Deliberately different glyph outlines and advances let tests spot accidental fallback.
OUTLINES = (
    [(55, 0), (170, 0), (170, 280), (360, 280), (360, 0), (480, 0), (480, 690),
     (360, 690), (360, 410), (170, 410), (170, 690), (55, 690)],
    [(35, 40), (210, 40), (210, 245), (650, 310), (650, 40), (800, 40), (800, 720),
     (650, 720), (650, 479), (210, 414), (210, 660), (35, 660)],
)


def make(ttf: bool):
    variant = 0 if ttf else 1
    advance = (540, 860)[variant]
    family = ("Image Fixture Sans", "Image Fixture CFF")[variant]
    postscript = family.replace(" ", "") + "-Regular"
    fb = FontBuilder(1000, isTTF=ttf)
    fb.setupGlyphOrder(GLYPHS)
    fb.setupCharacterMap({0x20: "space", 0x48: "H"})
    programs = {}
    for name in GLYPHS:
        pen = TTGlyphPen(None) if ttf else T2CharStringPen(advance, None)
        if name == "H":
            commands = OUTLINES[variant]
            pen.moveTo(commands[0])
            for point in commands[1:]:
                pen.lineTo(point)
            pen.closePath()
        programs[name] = pen.glyph() if ttf else pen.getCharString()
    if ttf:
        fb.setupGlyf(programs)
    else:
        fb.setupCFF(postscript, {"FullName": family + " Regular", "FamilyName": family, "Weight": "Regular"}, programs, {})
    fb.setupHorizontalMetrics({name: (advance, OUTLINES[variant][0][0] if name == "H" else 0) for name in GLYPHS})
    fb.setupHorizontalHeader(ascent=800, descent=-200)
    fb.setupNameTable({"familyName": family, "styleName": "Regular", "uniqueFontIdentifier": postscript,
                       "fullName": family + " Regular", "psName": postscript})
    fb.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200)
    fb.setupPost()
    fb.font.recalcTimestamp = False
    fb.font["head"].created = fb.font["head"].modified = 3800000000
    fb.save(HERE / ("workspace-sans.ttf" if ttf else "workspace-cff.otf"))


make(True)
make(False)
