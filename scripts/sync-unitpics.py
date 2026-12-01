#!/usr/bin/env python3
"""Sync the 9:11 unit build pictures an artifact needs into mockup/unitpics.

Usage:
    python scripts/sync-unitpics.py <game-data-dir> <artifact.zkr> [--out mockup/unitpics]

<game-data-dir> is an extracted Zero-K game folder. The needed UNIT DEF
names are read from the artifact's UDEF section; the picture for each is
game_dir/unitpics_9_11/<def>.png - the 9:11-aspect renders the game's own
UI shows in the rectangular build buttons and the selected-unit portrait
(gui_chili_selections_and_cursortip via GetRectangleBuildTexture), not
the legacy square unitpics/ set. Files are copied as-is (96x96 RGBA PNG);
missing ones are reported and the viewer falls back to the radar icon.
Run once per battle after regenerating the artifact.
"""
import json
import shutil
import struct
import sys
import zlib
from pathlib import Path


def read_zkr_defs(data: bytes):
    if data[:3] != b"ZKR":
        raise SystemExit("not a .zkr artifact (bad magic)")
    offset = 4
    while offset + 16 <= len(data):
        section_id = data[offset:offset + 4].decode("ascii", "replace").strip()
        version, = struct.unpack_from("<H", data, offset + 4)
        codec = data[offset + 6]
        raw_size, comp_size = struct.unpack_from("<II", data, offset + 8)
        payload = data[offset + 16:offset + 16 + comp_size]
        offset += 16 + comp_size
        if section_id != "UDEF":
            continue
        if codec == 1:
            payload = zlib.decompress(payload)
        elif codec != 0:
            raise SystemExit(f"UDEF codec {codec} not supported by this script")
        udef = json.loads(payload.decode("utf-8"))
        return sorted({row[1] for row in udef["units"] if row[1]})
    return []


def find_file(directory: Path, filename: str) -> Path | None:
    """Case-insensitive lookup (Windows game installs are case-insensitive:
    the def may be walkerLRarty while the file is walkerlrarty.png)."""
    direct = directory / filename
    if direct.exists():
        return direct
    lower = filename.lower()
    for entry in directory.iterdir():
        if entry.name.lower() == lower:
            return entry
    return None


def main() -> None:
    argv = sys.argv[1:]
    out_dir = Path("mockup/unitpics")
    if "--out" in argv:
        index = argv.index("--out")
        out_dir = Path(argv[index + 1])
        del argv[index:index + 2]
    if len(argv) != 2:
        raise SystemExit(__doc__)
    game_dir = Path(argv[0])
    artifact = Path(argv[1])
    out_dir.mkdir(parents=True, exist_ok=True)

    defs = read_zkr_defs(artifact.read_bytes())
    # commander portraits: every comm morph stage resolves to its chassis
    # pic (unitPicKeyFor in mockup/replay.js) - the game ships no per-def
    # pics for dynamic comm defs, so the five chassis portraits must be
    # present in every artifact's set
    defs += [f"comm{ch}" for ch in ("assault", "battle", "recon", "strike", "support")]
    print(f"{len(defs)} distinct unit defs in {artifact.name}")

    pics_dir = game_dir / "unitpics_9_11"
    used, missing = [], []
    for def_name in defs:
        target = out_dir / f"{def_name}.png"
        src = find_file(pics_dir, f"{def_name}.png")
        if src and src.exists():
            shutil.copyfile(src, target)
            used.append(def_name)
        else:
            missing.append(def_name)

    print(f"written {len(used)} unit pics -> {out_dir}")
    if missing:
        print(f"no unit pic (viewer falls back to the radar icon): {', '.join(missing)}")


if __name__ == "__main__":
    main()
