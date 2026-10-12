#!/usr/bin/env python3
"""Convert a PC/mobile Bedrock .mcworld into a decrypted PS4 save folder.

Usage:
    mcworld_to_ps4.py <world.mcworld> <template_ps4_save_dir> <output_dir>
                     [--profile P1] [--save-name NAME]

The template is any decrypted PS4 Minecraft save folder (its sce_sys/
keystone + icons are reused; only param.sfo's SUBTITLE/SAVEDATA_DIRECTORY
are updated). The output is a decrypted save folder ready for your PS4
save re-encryption workflow, plus a zip of it.

Pure standard library - no dependencies, no venv needed.
"""
import argparse, json, os, random, shutil, string, struct, sys, tempfile, zipfile

# Mojang's LevelDB fork uses a different sstable magic than stock LevelDB.
# Stock tools (plyvel etc.) must NEVER open these databases - they perform
# recovery on open and corrupt them. We only read the 8-byte trailer magic.
FORK_MAGIC = bytes.fromhex("57fb808b247547db")
STOCK_MAGIC = bytes.fromhex("57fb808852dbfdfb")

WORLD_FILES = ("level.dat", "level.dat_old", "levelname.txt",
               "world_resource_packs.json", "world_behavior_packs.json")


# ---------- minimal little-endian NBT parser (for level.dat) ----------
class NBTReader:
    def __init__(self, data):
        self.d = data
        self.p = 0

    def read(self, n):
        v = self.d[self.p:self.p + n]
        self.p += n
        return v

    def u8(self):
        return self.read(1)[0]

    def u16(self):
        return struct.unpack('<H', self.read(2))[0]

    def i32(self):
        return struct.unpack('<i', self.read(4))[0]

    def i64(self):
        return struct.unpack('<q', self.read(8))[0]

    def f32(self):
        return struct.unpack('<f', self.read(4))[0]

    def f64(self):
        return struct.unpack('<d', self.read(8))[0]

    def string(self):
        n = self.u16()
        return self.read(n).decode('utf-8', 'replace')

    def tag_payload(self, t):
        if t == 1:
            return self.u8()
        if t == 2:
            return struct.unpack('<h', self.read(2))[0]
        if t == 3:
            return self.i32()
        if t == 4:
            return self.i64()
        if t == 5:
            return self.f32()
        if t == 6:
            return self.f64()
        if t == 7:
            n = self.i32()
            return self.read(n)
        if t == 8:
            return self.string()
        if t == 9:
            et = self.u8()
            n = self.i32()
            return [self.tag_payload(et) for _ in range(n)]
        if t == 10:
            out = {}
            while True:
                st = self.u8()
                if st == 0:
                    break
                # Read the name into a variable first: in
                # `out[self.string()] = self.tag_payload(st)` CPython
                # evaluates the VALUE before the subscript, which
                # corrupts sequential stream parsing.
                nm = self.string()
                out[nm] = self.tag_payload(st)
            return out
        if t == 11:
            n = self.i32()
            return [self.i32() for _ in range(n)]
        if t == 12:
            n = self.i32()
            return [self.i64() for _ in range(n)]
        raise ValueError(f"bad tag {t}")


def parse_level_dat(path):
    """Return (storage_version, root_compound_dict) from a level.dat."""
    raw = open(path, 'rb').read()
    ver, ln = struct.unpack('<ii', raw[:8])
    r = NBTReader(raw[8:8 + ln])
    assert r.u8() == 10, "root not compound"
    r.string()  # root name (empty)
    return ver, r.tag_payload(10)


# ---------- param.sfo ----------
def _sfo_entries(d):
    """Yield (key, value_offset, value_max, index_pos) for a param.sfo."""
    assert d[:4] == b"\x00PSF", "not a param.sfo"
    _ver, kto, dto, n = struct.unpack("<IIII", d[4:20])
    pos = 20
    for _ in range(n):
        koff, _fmt, dlen, dmax, doff = struct.unpack("<HHIII", d[pos:pos + 16])
        kend = d.index(b"\x00", kto + koff)
        key = d[kto + koff:kend].decode()
        yield key, dto + doff, dmax, pos
        pos += 16


def patch_sfo(path, subtitle, savedir):
    """Update SUBTITLE and SAVEDATA_DIRECTORY in a param.sfo (in place)."""
    d = bytearray(open(path, "rb").read())
    for key, voff, vmax, ipos in _sfo_entries(d):
        if key in ("SUBTITLE", "SAVEDATA_DIRECTORY"):
            newval = (subtitle if key == "SUBTITLE" else savedir).encode() + b"\x00"
            if len(newval) > vmax:
                raise ValueError(f"{key}: value exceeds max {vmax}")
            d[voff:voff + vmax] = b"\x00" * vmax
            d[voff:voff + len(newval)] = newval
            struct.pack_into("<I", d, ipos + 4, len(newval))  # data_len
    open(path, "wb").write(d)


def get_title_id(sfo_path):
    """Read TITLE_ID from a param.sfo."""
    d = open(sfo_path, "rb").read()
    assert d[:4] == b"\x00PSF", "not a param.sfo"
    _ver, kto, dto, n = struct.unpack("<IIII", d[4:20])
    pos = 20
    for _ in range(n):
        koff, _fmt, dlen, _dmax, doff = struct.unpack("<HHIII", d[pos:pos + 16])
        kend = d.index(b"\x00", kto + koff)
        if d[kto + koff:kend].decode() == "TITLE_ID":
            return d[dto + doff:dto + doff + dlen].rstrip(b"\x00").decode()
        pos += 16
    return "UNKNOWN"


# ---------- conversion ----------
def rand_id(n=10):
    alpha = string.ascii_letters + string.digits
    return "".join(random.choice(alpha) for _ in range(n))


def check_db_magic(dbdir):
    """Verify .ldb table magic; return 'fork', 'stock', or raise."""
    for f in sorted(os.listdir(dbdir)):
        if not f.endswith(".ldb"):
            continue
        with open(os.path.join(dbdir, f), "rb") as fh:
            fh.seek(-8, 2)
            magic = fh.read(8)
        if magic == FORK_MAGIC:
            return "fork"
        if magic == STOCK_MAGIC:
            return "stock"
        raise ValueError(f"{f}: unrecognized sstable magic {magic.hex()}")
    raise ValueError("no .ldb files found in db/")


def main():
    ap = argparse.ArgumentParser(description="Convert .mcworld to decrypted PS4 save")
    ap.add_argument("mcworld", help=".mcworld file (PC/mobile Bedrock world)")
    ap.add_argument("template", help="decrypted PS4 save folder (sce_sys source)")
    ap.add_argument("outdir", help="output directory")
    ap.add_argument("--profile", default="P1", help="profile suffix, default P1")
    ap.add_argument("--save-name", default=None, help="override PS4 menu save name")
    a = ap.parse_args()

    tmp = tempfile.mkdtemp(prefix="mcworld_")
    try:
        # 1. extract mcworld
        if not zipfile.is_zipfile(a.mcworld):
            sys.exit("error: not a zip/.mcworld file: " + a.mcworld)
        with zipfile.ZipFile(a.mcworld) as z:
            z.extractall(tmp)
        # mcworlds sometimes nest the world one level down
        root = tmp
        if not os.path.isdir(os.path.join(tmp, "db")):
            subs = [d for d in os.listdir(tmp) if os.path.isdir(os.path.join(tmp, d))]
            cands = [d for d in subs if os.path.isdir(os.path.join(tmp, d, "db"))]
            if len(cands) == 1:
                root = os.path.join(tmp, cands[0])
            else:
                sys.exit("error: no db/ folder found in .mcworld")
        print("world root:", root)

        # 2. validate db magic
        magic = check_db_magic(os.path.join(root, "db"))
        print("table magic:", magic)
        if magic != "fork":
            print("WARNING: tables use stock LevelDB magic; PS4 game may reject them.")

        # 3. read level.dat
        ver, meta = parse_level_dat(os.path.join(root, "level.dat"))
        wname = meta.get("LevelName", "Unknown")
        print(f"world: {wname!r}  storage v{ver}  game v{meta.get('lastOpenedWithVersion')}")
        print(f"  seed={meta.get('RandomSeed')} gametype={meta.get('GameType')}")

        # 4. pack references?
        for pf in ("world_behavior_packs.json", "world_resource_packs.json"):
            p = os.path.join(root, pf)
            if os.path.exists(p):
                try:
                    packs = json.load(open(p))
                    if packs:
                        print(f"WARNING: {pf} references {len(packs)} pack(s); "
                              "install the packs on the PS4 separately.")
                except Exception:
                    pass

        # 5. build save folder
        save_id = f"BedrockWorld{rand_id()}@{a.profile}"
        menu_name = a.save_name or wname
        savedir = os.path.join(a.outdir, save_id)
        if os.path.exists(savedir):
            sys.exit("error: output exists: " + savedir)
        os.makedirs(savedir)

        # world files
        for fn in WORLD_FILES:
            src = os.path.join(root, fn)
            if os.path.exists(src):
                shutil.copy2(src, os.path.join(savedir, fn))
        # db (skip LOCK files)
        os.makedirs(os.path.join(savedir, "db"))
        for fn in sorted(os.listdir(os.path.join(root, "db"))):
            if fn == "LOCK":
                continue
            shutil.copy2(os.path.join(root, "db", fn),
                         os.path.join(savedir, "db", fn))
        # sce_sys from template (keystone + icons stay untouched)
        t_sce = os.path.join(a.template, "sce_sys")
        if not os.path.isdir(t_sce):
            sys.exit("error: template has no sce_sys/: " + a.template)
        shutil.copytree(t_sce, os.path.join(savedir, "sce_sys"))
        patch_sfo(os.path.join(savedir, "sce_sys", "param.sfo"), menu_name, save_id)

        # 6. info file (outside the save folder)
        info = (
            f"source .mcworld : {os.path.basename(a.mcworld)}\n"
            f"world name      : {wname}\n"
            f"ps4 save folder : {save_id}\n"
            f"menu name       : {menu_name}\n"
            f"table magic     : {magic}\n"
            f"world game ver  : {meta.get('lastOpenedWithVersion')}\n"
            "\nRe-encrypt this folder with your PS4 save workflow and copy it\n"
            "to the console like any other Minecraft save.\n"
        )
        open(os.path.join(a.outdir, save_id + ".txt"), "w").write(info)

        # 7. zip for delivery (save folder's CONTENTS at zip root, ZIP_STORED)
        title_id = get_title_id(os.path.join(savedir, "sce_sys", "param.sfo"))
        zname = f"Minecraft_{title_id}_{save_id.replace('@', '_')}.zip"
        zpath = os.path.join(a.outdir, zname)
        with zipfile.ZipFile(zpath, "w", zipfile.ZIP_STORED) as z:
            for dp, _dn, fns in os.walk(savedir):
                for fn in fns:
                    fp = os.path.join(dp, fn)
                    z.write(fp, os.path.relpath(fp, savedir))
        print("wrote:", zpath)
        print("save folder:", savedir)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
