#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Derive the bundled static faces at authoring time (FontTools 4.61.1)."""

import argparse
from hashlib import sha256
from pathlib import Path

from fontTools import __version__ as fonttools_version
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

FAMILIES = ("Sans", "Serif", "Mono")
DECOMPRESSED = {
    "Sans": "df7bab545fe96f7606d5df66b314880ed38f6bad0cdb3a588d5e5fd5004af9aa",
    "Serif": "32ca3423d869c452c1a3173331767ffaa9ff8e612dc9f97d29a953850aec809c",
    "Mono": "5923a70ba8339a8d8a07817627c35bb780016d3ca06a8f58fe7223c8dcc52815",
}
WEIGHTS = ((400, "Regular"), (700, "Bold"))
VARIABLE_TABLES = {"fvar", "gvar", "avar", "HVAR", "VVAR", "MVAR", "cvar"}


def derive(source: Path, destination: Path, face: str, weight: int, style: str) -> None:
    family = f"Niphra {face}"
    stem = f"Niphra{face}-{style}"
    if sha256(source.read_bytes()).hexdigest() != DECOMPRESSED[face]:
        raise ValueError(f"decompressed source fails SHA-256 verification: {source}")
    with TTFont(source, recalcTimestamp=False) as variable:
        axes = variable["fvar"].axes
        if (
            variable.flavor is not None
            or "glyf" not in variable
            or len(axes) != 1
            or axes[0].axisTag != "wght"
            or axes[0].defaultValue != 400
            or not axes[0].minValue <= weight <= axes[0].maxValue
            or variable["name"].getDebugName(1) != family
        ):
            raise ValueError(f"unexpected source face: {source}")
        font = instantiateVariableFont(variable, {"wght": weight}, updateFontNames=True, static=True)
        font.flavor = None
        font.recalcTimestamp = False
        names = {
            1: family,
            2: style,
            3: f"{stem};Elanor0.3.0;ImagesStatic",
            4: f"{family} {style}",
            6: stem,
            16: family,
            17: style,
        }
        for record in font["name"].names:
            if record.nameID in names:
                record.string = names[record.nameID]
        if any(font["name"].getDebugName(i) != names[i] for i in (1, 2, 3, 4, 6)):
            raise ValueError(f"incomplete static face names: {stem}")
        os2 = font["OS/2"]
        os2.usWeightClass = weight
        os2.fsSelection &= ~((1 << 0) | (1 << 5) | (1 << 6) | (1 << 9))
        os2.fsSelection |= 1 << (5 if weight == 700 else 6)
        font["head"].macStyle = (font["head"].macStyle & ~3) | int(weight == 700)
        if VARIABLE_TABLES.intersection(font.keys()) or font.getBestCmap() != variable.getBestCmap():
            raise ValueError(f"unexpected axes or character coverage in {stem}")
        font.save(destination / f"{stem}.ttf")
        font.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="directory of decompressed Niphra{Sans,Serif,Mono}-variable.ttf inputs")
    parser.add_argument("destination", type=Path, help="destination for the six static TTFs")
    args = parser.parse_args()
    if fonttools_version != "4.61.1":
        parser.error("FontTools 4.61.1 is required for these assets")
    for face in FAMILIES:
        for weight, style in WEIGHTS:
            derive(args.source / f"Niphra{face}-variable.ttf", args.destination, face, weight, style)


if __name__ == "__main__":
    main()
