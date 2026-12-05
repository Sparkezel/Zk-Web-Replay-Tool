#!/usr/bin/env python3
"""
sdfz_chat.py — extract player chat from Zero-K / Spring .sdfz replay files.

Parses the Spring demo format (rts/System/LoadSave/demofile.h, DEMOFILE_VERSION 5):

    [352-byte header][startscript text][demo stream][winners][player stats][team stats]

- the startscript is a Lua-table-ish config ([SECTION] { key=value; ... }); it
  lists players ([PLAYERn], name/team/spectator) and teams ([TEAMn], AllyTeam=).
- the demo stream is a sequence of { f32 modGameTime; u32 length; length bytes }
  chunks; one chunk holds one raw network message. Chat messages are type 7:
  [type u8][size u8][from u8][dest u8][text \0]; player names arrive as type 6:
  [type][size][playerNum u8][name \0].
- map pings are NETMSG_MAPDRAW point markers: upstream Spring sends them as
  type 31 ([31][size u8][from u8][action u8][x i16][z i16][label \0], action
  0 = point / 1 = erase / 2 = line); Zero-K engine builds renumber the message
  to 32 and widen the coordinates to 32 bit:
  [32][size u8][from u8][action u8][x i32][z i32][0x00][label \0].
  Point pings are exported with kind "ping" (lines/erases are drawing noise).

Chat destination byte (dest):
    254 = all chat        252 = team/ally chat     253 = spectator chat
    255 = lobby relay (autohost)          dest < 252 (and != 0) = whisper

The demo recorder records lobby-relay (dest 255) messages once per receiving
client (~17-20 near-identical copies a few seconds apart, `from` = receiving
slot); those copies are collapsed. Genuine repeats are kept.

Outputs:
    <replay>-chat.txt   full log: [wallclock UTC | game time] [kind] sender: text
    chatlog.txt         (--chatlog) only chat, polls and votes; lobby relays out
    chatlog-clean.txt   (--clean) cleaned-up chatlog: game time + name + text

Usage:
    python scripts/sdfz_chat.py <replay.sdfz|.sdf> [-o out.txt] [--chatlog] [--clean]

Only Python 3.8+ stdlib is used.
"""
import argparse
import datetime
import gzip
import os
import re
import struct
import sys
from collections import defaultdict

DEMOFILE_MAGIC = b"spring demofile"
DEMOFILE_HEADER_SIZE = 352
MSG_CHAT = 7
MSG_PLAYERNAME = 6
MSG_MAPDRAW = 31            # upstream Spring engine
MSG_MAPDRAW_ZK = 32         # Zero-K engine fork: renumbered + 32-bit coords
MAPDRAW_POINT = 0
MAPDRAW_ERASE = 1
MAPDRAW_LINE = 2

TO_ALLIES = 252
TO_SPECTATORS = 253
TO_EVERYONE = 254
TO_LOBBY = 255


# ---------------------------------------------------------------- header ----
class DemoHeader:
    pass


def parse_header(raw):
    if len(raw) < DEMOFILE_HEADER_SIZE:
        raise ValueError(f"demo too small: {len(raw)} bytes")
    if raw[:15] != DEMOFILE_MAGIC:
        raise ValueError(f"not a spring demofile, magic={raw[:16]!r}")
    h = DemoHeader()
    h.version, h.headerSize = struct.unpack_from("<ii", raw, 16)
    h.versionString = raw[24:24 + 256].split(b"\0")[0].decode("utf-8", "replace")
    h.gameID = raw[24 + 256:24 + 256 + 16]
    (h.unixTime,) = struct.unpack_from("<Q", raw, 24 + 256 + 16)
    ints = struct.unpack_from("<12i", raw, 24 + 256 + 16 + 8)
    (h.scriptSize, h.demoStreamSize, h.gameTime, h.wallclockTime, h.numPlayers,
     h.playerStatSize, h.playerStatElemSize, h.numTeams, h.teamStatSize,
     h.teamStatElemSize, h.teamStatPeriod, h.winningAllyTeamsSize) = ints
    return h


# ------------------------------------------------------ startscript parse ---
def parse_startscript(text):
    """Mirror of the TS startscript parser: `[section] { key=value; }`; values
    may span lines until a trailing `;` (startboxes span multiple lines)."""
    sections = {}
    stack = []
    pending = None
    pending_value = ""

    def assign(line, target):
        eq = line.find("=")
        if eq < 0:
            return
        target[line[:eq].strip()] = line[eq + 1:].strip().rstrip(";").strip()

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("//") or line.startswith("#"):
            continue
        if pending is not None:
            pending_value += "\n" + raw_line
            if line.endswith(";"):
                target = stack[-1][1] if stack else {}
                target[pending] = pending_value.strip().rstrip(";").strip()
                pending = None
            continue
        if line.startswith("[") and line.endswith("]"):
            section = {}
            sections.setdefault(line[1:-1], []).append(section)
            stack.append((line[1:-1], section))
            continue
        if line == "{":
            continue
        if line == "}":
            if stack:
                stack.pop()
            continue
        if line.endswith(";"):
            target = stack[-1][1] if stack else {}
            assign(line, target)
        elif "=" in line:
            eq = line.find("=")
            pending = line[:eq].strip()
            pending_value = line[eq + 1:]

    if pending is not None and stack:
        stack[-1][1][pending] = pending_value.strip().rstrip(";").strip()
    return sections


def _int_or_none(value):
    val = str(value).strip().rstrip(";")
    return int(val) if val.lstrip("-").isdigit() and val.lstrip("-") else None


def cget(sec, name):
    """Case-insensitive key lookup (scripts mix `AllyTeam=` and `allyteam=`)."""
    for k, v in sec.items():
        if k.lower() == name:
            return v
    return ""


def parse_roster(sections):
    """Players by demo player number (= startscript PLAYERn index), with the
    ally team resolved through [TEAMn] sections' AllyTeam=."""
    players = {}
    for key, secs in sections.items():
        m = re.match(r"^(?i:player)(\d+)$", key)
        if not m:
            continue
        for sec in secs:
            players[int(m.group(1))] = {
                "name": str(cget(sec, "name")).strip() or f"player{m.group(1)}",
                "team": _int_or_none(cget(sec, "team")),
                "spectator": str(cget(sec, "spectator") or "0").strip() != "0",
            }
    ally_of_team = {}
    for key, secs in sections.items():
        m = re.match(r"^(?i:team)(\d+)$", key)
        if not m:
            continue
        for sec in secs:
            ally = _int_or_none(cget(sec, "allyteam"))
            if ally is not None:
                ally_of_team[int(m.group(1))] = ally
    for p in players.values():
        p["allyteam"] = None if p["spectator"] else ally_of_team.get(p["team"])
    return players


# ---------------------------------------------------------------- stream ----
def parse_mapdraw(data):
    """Decode one NETMSG_MAPDRAW payload. Zero-K engine builds renumbered the
    message to 32 and widened its coordinates to 32 bit; upstream Spring uses
    id 31 with 16-bit coordinates. Both are handled here.

    Returns (from_player, x, z, label) for POINT messages, else None
    (line/erase strokes are drawing, not announcements).

    Layouts (messageSize byte = total length, incl. id):
        upstream (31): [31][size u8][from u8][action u8][x i16][z i16][label \0]
        zero-k   (32): [32][size u8][from u8][action u8][x i32][z i32][0][label \0]
    action: 0 = point, 1 = erase, 2 = line (line carries 4 coords, no label;
    the ZK fork adds one reserved 0x00 byte after the coords of points/lines).
    """
    if len(data) < 6:
        return None
    action = data[3]
    wide = data[0] == MSG_MAPDRAW_ZK
    if action != MAPDRAW_POINT:
        return None  # erase/line: not chat-relevant
    x, z = struct.unpack_from("<ii" if wide else "<hh", data, 4)
    start = 13 if wide else 8  # reserved 0x00 byte sits before the label
    if len(data) <= start:
        return None
    label = data[start:].split(b"\0")[0].decode("utf-8", "replace")
    return data[2], x, z, label


def extract(raw):
    """Parse a (possibly gzipped) .sdfz demo. Returns (header, map_name,
    players, names, chat) where chat is a list of (modGameTime, from, dest,
    text)."""
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    header = parse_header(raw)

    script_start = header.headerSize
    script = raw[script_start:script_start + header.scriptSize]
    script = script.rstrip(b"\0").decode("utf-8", "replace")
    sections = parse_startscript(script)
    players = parse_roster(sections)
    map_name = ""
    for key, secs in sections.items():
        if key.lower() == "game":
            for sec in secs:
                val = cget(sec, "mapname")
                if val:
                    map_name = str(val).strip()
                    break
        if map_name:
            break

    names = {}
    chat = []
    pings = []
    last_mgt = 0.0
    pos = header.headerSize + header.scriptSize
    end = min(pos + max(header.demoStreamSize, 0), len(raw))
    while pos + 8 <= end:
        mod_game_time, length = struct.unpack_from("<fI", raw, pos)
        pos += 8
        if length > end - pos:
            break  # truncated stream
        data = raw[pos:pos + length]
        pos += length
        last_mgt = mod_game_time
        msg_type = data[0]
        if msg_type == MSG_PLAYERNAME and len(data) >= 4:
            names[data[2]] = data[3:].split(b"\0")[0].decode("utf-8", "replace")
        elif msg_type == MSG_CHAT and len(data) >= 4:
            text = data[4:].split(b"\0")[0].decode("utf-8", "replace")
            chat.append((mod_game_time, data[2], data[3], text))
        elif msg_type in (MSG_MAPDRAW, MSG_MAPDRAW_ZK):
            ping = parse_mapdraw(data)
            if ping:
                from_num, x, z, label = ping
                pings.append((mod_game_time, from_num, x, z, label))
    header.lastModGameTime = last_mgt
    return header, map_name, players, names, chat, pings


# ------------------------------------------------------------- chat model ---
def classify(dest, from_num, text, players, names):
    """Return (kind, sender, target) for one chat record."""
    info = players.get(from_num) or {}
    sender = names.get(from_num) or info.get("name") \
        or (f"player {from_num}" if from_num < TO_ALLIES else "Autohost")
    if dest == TO_LOBBY:
        return "lobby", "Autohost", None
    if dest == TO_EVERYONE or dest == 0:  # 0 = everyone in demo chat records
        return "all", sender, None
    if dest == TO_ALLIES:
        return "team", sender, None
    if dest == TO_SPECTATORS:
        return "spec", sender, None
    if 0 < dest < TO_ALLIES:  # whisper to player number `dest`
        target = names.get(dest) or players.get(dest, {}).get("name") or f"player {dest}"
        return "whisper", sender, target
    return f"chat({dest})", sender, None


def dedupe(chat):
    """Collapse per-receiver duplicate copies written by the demo recorder.
    Lobby relays (dest 255) are recorded once per connected client (~17-20
    copies, interleaved with other relays), so collapse identical lobby texts
    within a rolling 60 s window; other destinations collapse only consecutive
    exact repeats within 5 s (e.g. repeated poll tallies)."""
    out = []
    last_lobby = {}
    for mgt, from_num, dest, text in chat:
        if dest == TO_LOBBY:
            if mgt - last_lobby.get(text, -60.0) < 60.0:
                continue  # per-receiver duplicate of the same lobby broadcast
            last_lobby[text] = mgt
        elif out and (dest, text) == (out[-1][2], out[-1][3]) and mgt - out[-1][0] < 5.0:
            continue  # exact repeat burst (e.g. repeated poll tally)
        out.append((mgt, from_num, dest, text))
    return out


def collect_records(header, players, names, chat, pings):
    """Classify + dedupe chat into structured records:
    (mgt, kind, sender, target, ally, text) tuples, lobby nick resolved.
    Map ping points arrive as their own kind; the merged list is chronological."""
    records = []
    for mgt, from_num, x, z, label in pings:
        info = players.get(from_num) or {}
        sender = names.get(from_num) or info.get("name") or f"player {from_num}"
        text = f"point at ({x}, {z})"
        if label:
            text += f' "{label}"'
        records.append((mgt, "ping", sender, None, ally_label(players, from_num), text))
    for mgt, from_num, dest, text in dedupe(chat):
        kind, sender, target = classify(dest, from_num, text, players, names)

        # votes: player casts (`!vote n`, `!y`, `!n`), autohost polls announce
        if kind in ("all", "team", "spec") and re.match(r"^!(vote\b|[yn]\b)", text.strip()):
            kind = "vote"
        elif kind == "all" and sender == "Autohost":
            if text.startswith("Poll:"):
                kind = "vote-ended" if "[END:" in text else "vote-in-progress"
            elif "vote" in text.lower():
                kind = "vote"
            elif text.startswith("SPRINGIE:"):
                kind = "lobby"

        ally = ally_label(players, from_num)
        if kind == "lobby" or (sender == "Autohost" and kind in ("all", "team", "spec")):
            # autohost relays of lobby chatter carry `<nick>text`; the raw
            # sender slot varies across the per-receiver copies
            m = re.match(r"^<(.+?)>(.*)$", text, re.S)
            if m:
                kind, sender, target, text = "lobby", m.group(1), None, m.group(2)
        if kind == "lobby" or sender == "Autohost":
            ally = None  # the receiver's ally team says nothing about a relay
        records.append((mgt, kind, sender, target, ally, text))
    records.sort(key=lambda r: r[0])  # merge chat + pings chronologically
    return records


def ally_label(players, num):
    info = players.get(num)
    if not info:
        return None
    if info["spectator"]:
        return "spec"
    if info["allyteam"] is not None:
        return f"ally {info['allyteam']}"
    return None


def stamp(header, mgt):
    wall = datetime.datetime.fromtimestamp(header.unixTime + mgt, datetime.timezone.utc)
    game = datetime.datetime(2000, 1, 1) + datetime.timedelta(seconds=mgt)
    return f"{wall:%Y-%m-%d %H:%M:%S} UTC | {game:%H:%M:%S}"


def game_time_s(mgt):
    game = datetime.datetime(2000, 1, 1) + datetime.timedelta(seconds=mgt)
    return f"{game:%H:%M:%S}"


def chatlog_records(records):
    """Chat, polls and votes only (no lobby relays)."""
    return [r for r in records if r[1] != "lobby"]


def render_full(header, records):
    """Full log: [wallclock UTC | game time] [kind] sender (ally N): text"""
    lines = []
    for mgt, kind, sender, target, ally, text in records:
        stamp_s = stamp(header, mgt)
        label = f"{sender} ({ally})" if ally else sender
        if kind == "whisper":
            lines.append(f"[{stamp_s}] [whisper -> {target}] {label}: {text}")
        else:
            lines.append(f"[{stamp_s}] [{kind}] {label}: {text}")
    return lines


def render_clean(records):
    """Cleaned-up log: game time only, no wallclock, no ally tags, lobby out:
        [00:01:23] Name: text            (chat)
        [00:01:23] Name -> Bob: psst     (whisper)
        [00:01:23] [vote] Name: !vote 1
        [00:01:23] [poll] Autohost: Poll: ..."""
    tag = {"vote": "[vote] ", "vote-in-progress": "[poll] ", "vote-ended": "[poll ended] ",
           "ping": "[ping] "}
    lines = []
    for mgt, kind, sender, target, ally, text in chatlog_records(records):
        who = f"{sender} -> {target}" if kind == "whisper" else sender
        tag_s = {"vote": "[vote] ", "vote-in-progress": "[poll] ",
                 "vote-ended": "[poll ended] "}.get(kind, "")
        lines.append(f"[{game_time_s(mgt)}] {tag_s}{who}: {text}")
    return lines


EPILOG = r"""loading replays:
  - drag & drop a .sdfz file onto scripts\sdfz_chat.bat in Explorer (works
    even without a Python file association); the console stays open and the
    chat log is written next to the replay as <name>-chat.txt
  - drag & drop onto scripts\sdfz_chat_split.bat to get BOTH logs at once,
    each in its own folder next to the replay:
      full\<name>-chat.txt        big log (every line, lobby relays included)
      stripped\<name>-chatlog.txt small log (chat, polls and votes only)
  - or drag & drop the replay onto scripts\sdfz_chat.py directly if .py
    files are associated with Python on your machine
  - or from a terminal: python scripts\sdfz_chat.py "C:\path\to\replay.sdfz"
    (quote paths with spaces); output lands next to the replay by default
"""


def _pause_if_interactive():
    # When launched by double-click or drag & drop on Windows the console
    # window closes as soon as the script exits; keep it open so the output
    # can be read. No-op for piped/redirected output and on other systems.
    if os.name == "nt" and sys.stdin is not None and sys.stdin.isatty():
        try:
            input("\nPress Enter to close...")
        except (EOFError, KeyboardInterrupt):
            pass


def main(argv=None):
    ap = argparse.ArgumentParser(
        description="Extract chat from a Zero-K .sdfz replay",
        epilog=EPILOG,
        formatter_class=argparse.RawDescriptionHelpFormatter,
        add_help=False,  # -h/-help/--help added below with action="help"
    )
    ap.add_argument("replay", nargs="?", help="path to a .sdfz (gzip) or .sdf replay file")
    ap.add_argument("-o", "--out", help="output text file (default: <replay>-chat.txt)")
    ap.add_argument("--chatlog", nargs="?", const="chatlog.txt", default=None, metavar="PATH",
                    help="also write a chatlog.txt (default name; next to the output) "
                         "containing only chat, polls and votes — lobby/autohost "
                         "relay lines are excluded")
    ap.add_argument("--clean", nargs="?", const="chatlog-clean.txt", default=None, metavar="PATH",
                    help="also write a cleaned-up chatlog (default chatlog-clean.txt; "
                         "next to the output): game time only, compact `Name: text` "
                         "lines, no wallclock/ally annotations, lobby excluded")
    ap.add_argument("-h", "-help", "--help", action="help",
                    help="show this help message and exit")
    if argv is None:
        argv = sys.argv[1:]
    if not argv:  # no arguments at all -> help instead of a usage error
        ap.print_help()
        _pause_if_interactive()
        return 0

    args = ap.parse_args(argv)
    if args.replay is None:
        ap.print_help()
        return 0

    with open(args.replay, "rb") as fh:
        raw = fh.read()
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)

    header, map_name, players, names, chat, pings = extract(raw)
    records = collect_records(header, players, names, chat, pings)
    formatted = render_full(header, records)

    out_path = args.out or re.sub(r"\.(sdfz|sdf)$", "", args.replay, flags=re.I) + "-chat.txt"

    def resolve(extra):
        if os.path.dirname(extra):  # explicit path used as-is
            return extra
        return os.path.join(os.path.dirname(os.path.abspath(out_path)), extra)

    def write_log(path, header_lines, lines):
        # outputs may point into not-yet-existing folders (e.g. full\, stripped\)
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        with open(path, "w", encoding="utf-8") as fh:
            for hl in header_lines:
                fh.write(hl + "\n")
            for line in lines:
                fh.write(line + "\n")

    wall = datetime.datetime.fromtimestamp(header.unixTime, datetime.timezone.utc)
    duration = f"{max(header.gameTime, getattr(header, 'lastModGameTime', 0)):.0f}s"
    full_header = [
        f"Chat log — {args.replay}",
        f"Map: {map_name or '?'}  |  engine: {header.versionString}"
        f"  |  players: {header.numPlayers} slots",
        f"Game start (UTC): {wall:%Y-%m-%d %H:%M:%S}  |  duration: {duration}",
        "Format: [wallclock UTC | game time] [kind] sender (ally N): text",
        "Kinds: all, team, spec, whisper, lobby (autohost relay), "
        "vote, vote-in-progress, vote-ended, ping (map point)",
        "=" * 78,
    ]
    write_log(out_path, full_header, formatted)
    print(f"wrote {len(records)} chat lines to {out_path}")

    if args.chatlog:
        chat_only = chatlog_records(records)
        chatlog_path = resolve(args.chatlog)
        write_log(chatlog_path, [
            f"Chat log (chat, polls and votes only) — {args.replay}",
            f"Game start (UTC): {wall:%Y-%m-%d %H:%M:%S}  |  duration: {duration}",
            "=" * 78,
        ], render_full(header, chat_only))
        print(f"wrote {len(chat_only)} chat/poll/vote lines to {chatlog_path}")

    if args.clean:
        cleaned = chatlog_records(records)
        write_log(resolve(args.clean), [
            f"Chat log (cleaned) — {args.replay}",
            "=" * 78,
        ], render_clean(cleaned))
        print(f"wrote {len(cleaned)} cleaned chat lines to {resolve(args.clean)}")

    _pause_if_interactive()


if __name__ == "__main__":
    main()
